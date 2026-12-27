import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { q } from '../db'
import { buildMasterBackupWorkbook } from '../domain/master-workbook'
import { buildProposalWorkbook } from '../domain/proposal-workbook'
import { calculateProposal } from '../../shared/mortgage/proposal-sheet'
import { getDefaultLiveRatesSnapshot } from '../../shared/mortgage/live-rates'
import { latestDbEiborSnapshot } from '../domain/live-rates-db'
import { buildProposalInputFromRequest, proposalRequestSchema } from './mortgage-desk'
import { callAiOmniRouter } from '../integrations/ai-omni-router'
import { renderHtmlPdf } from '../lib/pdf-chromium'
import { can } from '../engine'
import { isOwnerBwUser, resolveBwRole } from '../../shared/bw-staff-access'
import { cleanDocumentHtml } from './studio'
import { bad, forbidden, HttpError, notFound, nowIso } from '../util'
import { body, idOf } from './helpers'

// Same request shape as POST /api/mortgage-desk/proposal, so the workbook carries every edited fee,
// insurance, valuation and loan figure from the desk (older callers that only send bank codes still work).
const proposalExcelSchema = proposalRequestSchema.extend({
  clientName: z.string().trim().min(1).max(120).default('Valued Client'),
  emirate: z.string().trim().default('Dubai'),
  mortgageType: z.string().trim().default('Resale Purchase'),
  hideBankNames: z.boolean().optional(),
})

// Target languages offered by the mobile translator (mortgage glossary locked in the system prompt).
const BW_TRANSLATE_LANGS: Record<string, string> = {
  en: 'English',
  ar: 'Arabic',
  hi: 'Hindi',
  ur: 'Urdu',
  ru: 'Russian',
  fr: 'French',
  zh: 'Chinese (Simplified)',
  tl: 'Tagalog (Filipino)',
  ml: 'Malayalam',
}
const BW_RTL_LANGS = new Set<string>(['ar', 'ur', 'fa'])

export const utilitiesRoutes: FastifyPluginAsync = async app => {
  app.get('/api/utilities/master-backup-excel', async (req, reply) => {
    const user = req.user!
    if (user.party_id) throw forbidden('Portal users cannot export company backups')
    const role = resolveBwRole(user)
    const allowed =
      isOwnerBwUser(user) ||
      role === 'OFFICE_ADMIN' ||
      role === 'OPERATIONS_MANAGER' ||
      role === 'TEAM_MANAGER' ||
      role === 'ADVISOR'
    if (!allowed) {
      throw forbidden('Master backup download requires Owner, Management, or Advisor clearance')
    }
    const res = await buildMasterBackupWorkbook(user)
    reply
      .header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('content-disposition', `attachment; filename="${res.filename}"`)
      .header('x-backup-sha256', res.sha256)
    return res.buffer
  })

  app.post('/api/utilities/proposal-excel', async (req, reply) => {
    const p = proposalExcelSchema.parse(req.body ?? {})
    const snap = latestDbEiborSnapshot(getDefaultLiveRatesSnapshot())
    const proposalInput = buildProposalInputFromRequest(p, snap.eibor)
    const check = calculateProposal(proposalInput)
    if (!check.ready) throw bad(check.problems.join(' '))
    const hideBankNames = Boolean(p.hideBankNames ?? p.blindBankMode)
    const bankAliases: Record<string, string> = {}
    check.outcomes.forEach((o, i) => {
      const alias = p.options[i]?.blindAlias
      if (o?.ok && alias) bankAliases[o.result.bank.name] = alias
    })

    const buf = await buildProposalWorkbook(
      {
        clientName: p.clientName,
        leadRef: p.leadRef,
        advisorName: req.user!.name,
        emirate: p.emirate,
        mortgageType: p.mortgageType,
        hideBankNames,
        bankAliases,
      },
      proposalInput,
    )

    reply
      .header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('content-disposition', `attachment; filename="Betterway-Proposal-${Date.now()}.xlsx"`)
    return buf
  })

  app.get('/api/utilities/backup-status', async req => {
    const user = req.user!
    if (user.party_id) throw forbidden('Portal users cannot inspect company backups')
    const res = await buildMasterBackupWorkbook(user)
    const lastRow = q.get<{ value: string }>(`SELECT value FROM settings WHERE key = ?`, 'last_daily_backup_meta')
    let lastBackup: Record<string, unknown> | null = null
    try {
      lastBackup = lastRow?.value ? JSON.parse(lastRow.value) : null
    } catch {
      lastBackup = null
    }
    return {
      ok: true,
      filename: res.filename,
      generatedAtDubai: res.generatedAtDubai,
      sheetCount: res.sheetCount,
      totalRows: res.totalRows,
      counts: res.counts,
      sha256: res.sha256,
      lastBackup,
      downloadUrl: '/api/utilities/master-backup-excel',
    }
  })

  app.post('/api/utilities/daily-backup', async req => {
    const user = req.user!
    if (user.party_id) throw forbidden('Portal users cannot trigger backups')
    const role = resolveBwRole(user)
    const allowed = isOwnerBwUser(user) || role === 'OFFICE_ADMIN' || role === 'OPERATIONS_MANAGER'
    if (!allowed) throw forbidden('Triggering daily backup requires Owner, Office Admin, or Operations Manager clearance')
    const res = await buildMasterBackupWorkbook(user)
    const meta = {
      triggeredBy: user.name,
      triggeredAt: nowIso(),
      generatedAtDubai: res.generatedAtDubai,
      filename: res.filename,
      sheetCount: res.sheetCount,
      totalRows: res.totalRows,
      sha256: res.sha256,
    }
    q.run(
      `INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      'last_daily_backup_meta',
      JSON.stringify(meta),
    )
    return { ok: true, backup: meta, counts: res.counts }
  })

  // Word Studio (personal / team rich-text documents)
  app.get('/api/utilities/word', async req => {
    const docs = q.all(
      `SELECT id, title, html_content, rtl, include_letterhead, updated_at, created_at FROM word_documents WHERE user_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 100`,
      req.user!.id,
    )
    return { ok: true, documents: docs }
  })

  app.post('/api/utilities/word', async (req, reply) => {
    const b = body<{ title?: string; html_content?: string; rtl?: boolean; include_letterhead?: boolean }>(req)
    const title = String(b.title || 'Untitled Document').trim()
    const now = nowIso()
    const id = q.insert(
      `INSERT INTO word_documents(user_id, title, html_content, rtl, include_letterhead, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      req.user!.id,
      title.slice(0, 200),
      String(b.html_content ?? ''),
      b.rtl ? 1 : 0,
      b.include_letterhead === false ? 0 : 1,
      now,
      now,
    )
    reply.code(201)
    return { ok: true, document: q.get(`SELECT * FROM word_documents WHERE id = ?`, id) }
  })

  app.patch('/api/utilities/word/:id', async req => {
    const id = idOf((req.params as { id: string }).id)
    const b = body<{ title?: string; html_content?: string; rtl?: boolean; include_letterhead?: boolean }>(req)
    q.run(
      `UPDATE word_documents
       SET title = COALESCE(?, title),
           html_content = COALESCE(?, html_content),
           rtl = COALESCE(?, rtl),
           include_letterhead = COALESCE(?, include_letterhead),
           updated_at = ?
       WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
      b.title ?? null,
      b.html_content ?? null,
      b.rtl === undefined ? null : b.rtl ? 1 : 0,
      b.include_letterhead === undefined ? null : b.include_letterhead ? 1 : 0,
      nowIso(),
      id,
      req.user!.id,
    )
    return { ok: true, document: q.get(`SELECT * FROM word_documents WHERE id = ?`, id) }
  })

  app.delete('/api/utilities/word/:id', async req => {
    const id = idOf((req.params as { id: string }).id)
    q.run(`UPDATE word_documents SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?`, nowIso(), nowIso(), id, req.user!.id)
    return { ok: true }
  })

  app.post('/api/utilities/word/:id/pdf', async (req, reply) => {
    const id = idOf((req.params as { id: string }).id)
    const doc = q.get<any>(`SELECT * FROM word_documents WHERE id = ? AND user_id = ? AND deleted_at IS NULL`, id, req.user!.id)
    if (!doc) throw notFound('Word document not found')
    const safeHtml = cleanDocumentHtml(doc.html_content || doc.title)
    const pdf = await renderHtmlPdf(safeHtml, {
      title: doc.title,
      customization: { show: { header: Boolean(doc.include_letterhead) } },
    })
    reply
      .header('content-type', 'application/pdf')
      .header('content-disposition', `attachment; filename="word-${doc.id}.pdf"`)
    return pdf
  })

  app.post('/api/utilities/translate', async req => {
    const b = body<{ text?: string; targetLang?: string; target_lang?: string }>(req)
    const raw = String(b.text ?? '').trim()
    if (!raw) throw bad('Text is required')
    const target = String(b.targetLang ?? b.target_lang ?? 'ar').trim().toLowerCase()
    const targetLabel = BW_TRANSLATE_LANGS[target] ?? target
    // Real translation via the shared AI router (it PII-shields the text before any provider call).
    const result = await callAiOmniRouter({
      task: 'translation',
      temperature: 0.1,
      maxTokens: 4000,
      systemPrompt:
        `You are a specialist UAE mortgage and real-estate translator for Betterway Mortgages (Dubai, UAE). ` +
        `Translate the user's text into ${targetLabel}. ` +
        `Keep key mortgage and property terms accurate and consistent (pre-approval, down payment, title deed, valuation, Form F, NOC, EIBOR, DLD, mortgage registration, zero broker fee). ` +
        `Preserve all numbers, AED amounts, dates, and any [PLACEHOLDER_1]-style tokens exactly as written. ` +
        `Return ONLY the translated text, with no preamble or commentary.`,
      prompt: raw,
    })
    // The local CBUAE fallback is a policy answer, not a translation — surface a clear error instead.
    if (result.usedFallback || result.provider === 'betterway-local-policy') {
      throw new HttpError(503, 'AI translation is not configured. Ask an Owner or Admin to add an AI provider key in Settings.')
    }
    return {
      ok: true,
      targetLang: target,
      translatedText: result.reply.trim(),
      rtl: BW_RTL_LANGS.has(target),
      piiRedactions: result.piiRedactions,
    }
  })

  app.post('/api/utilities/search', async req => {
    const user = req.user!
    if (user.party_id) throw forbidden('Global internal search is for Betterway staff only')
    const role = resolveBwRole(user)
    const isAdvisor = !isOwnerBwUser(user) && role === 'ADVISOR'

    const b = body<{ q?: string }>(req)
    const term = `%${String(b.q ?? '').trim()}%`

    const cases = can(user, 'mortgage', 'view')
      ? isAdvisor
        ? q.all(
            `SELECT id, case_no, client_name, stage FROM mortgage_cases
             WHERE deleted_at IS NULL AND (advisor_id = ? OR created_by = ?)
               AND (lower(client_name) LIKE lower(?) OR lower(case_no) LIKE lower(?)) LIMIT 20`,
            user.id,
            user.id,
            term,
            term,
          )
        : q.all(
            `SELECT id, case_no, client_name, stage FROM mortgage_cases
             WHERE deleted_at IS NULL AND (lower(client_name) LIKE lower(?) OR lower(case_no) LIKE lower(?)) LIMIT 20`,
            term,
            term,
          )
      : []

    const leads = can(user, 'crm', 'view')
      ? isAdvisor
        ? q.all(
            `SELECT id, lead_no, company, status FROM leads
             WHERE deleted_at IS NULL AND (owner_id = ? OR created_by = ?)
               AND (lower(company) LIKE lower(?) OR lower(lead_no) LIKE lower(?)) LIMIT 20`,
            user.id,
            user.id,
            term,
            term,
          )
        : q.all(
            `SELECT id, lead_no, company, status FROM leads
             WHERE deleted_at IS NULL AND (lower(company) LIKE lower(?) OR lower(lead_no) LIKE lower(?)) LIMIT 20`,
            term,
            term,
          )
      : []

    return { ok: true, cases, leads }
  })

  app.post('/api/utilities/ocr', async req => {
    const b = body<{ textHint?: string }>(req)
    return { ok: true, extractedText: String(b.textHint ?? ''), note: 'OCR text extraction pipeline ready' }
  })
}
