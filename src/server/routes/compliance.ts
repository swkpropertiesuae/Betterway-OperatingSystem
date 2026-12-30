import type { FastifyPluginAsync } from 'fastify'
import { q, tx } from '../db'
import { createRecord, getDef, updateRecord } from '../engine'
import { generateGoAmlXml } from '../../shared/mortgage/statutory'
import { bad, todayStr } from '../util'
import { extractProxyClientIp } from '../app'
import { body, idOf, need, reqCtx } from './helpers'

/** The client a KYC check is about, from a typed name. A name that fits two clients is refused: the check must not land on the wrong person. */
function kycClientId(name: string, ctx: ReturnType<typeof reqCtx>): number {
  if (!name) throw bad('Enter the client’s full legal name')
  const found = q.all<{ id: number }>(`SELECT id FROM parties WHERE deleted_at IS NULL AND lower(trim(name)) = lower(?) LIMIT 2`, name)
  if (found.length > 1) throw bad(`More than one client is called ${name}. Add the check from the client’s own record instead.`)
  return found[0]?.id ?? Number(createRecord(getDef('parties'), { name, is_customer: true }, ctx).id)
}

export const complianceRoutes: FastifyPluginAsync = async app => {
  app.get('/api/compliance/dashboard', async req => {
    need(req, 'compliance', 'view')
    const kycPending = q.val<number>(`SELECT COUNT(*) FROM kyc_checks WHERE deleted_at IS NULL AND result = 'Pending'`) ?? 0
    const kycFlagged = q.val<number>(`SELECT COUNT(*) FROM kyc_checks WHERE deleted_at IS NULL AND result = 'Fail'`) ?? 0
    const amlOpen = q.val<number>(`SELECT COUNT(*) FROM aml_reports WHERE deleted_at IS NULL AND status <> 'Closed'`) ?? 0
    const openCases = q.val<number>(`SELECT COUNT(*) FROM compliance_cases WHERE deleted_at IS NULL AND status <> 'Closed'`) ?? 0
    const dueItems = q.all(`SELECT * FROM compliance_items WHERE deleted_at IS NULL ORDER BY expiry_date ASC LIMIT 40`)

    return {
      ok: true,
      metrics: { kycPending, kycFlagged, amlOpen, openCases },
      items: dueItems,
    }
  })

  app.get('/api/compliance/kyc', async req => {
    need(req, 'compliance', 'view')
    const checks = q.all(
      `SELECT k.*, p.name AS client_name, p.risk_rating
         FROM kyc_checks k LEFT JOIN parties p ON p.id = k.party_id
        WHERE k.deleted_at IS NULL ORDER BY k.id DESC LIMIT 200`,
    )
    return { ok: true, checks }
  })

  app.post('/api/compliance/kyc', async (req, reply) => {
    need(req, 'compliance', 'create')
    const b = body<Record<string, any>>(req)
    const ctx = reqCtx(req)
    const rec = tx(() => {
      const partyId = Number(b.party_id) || kycClientId(String(b.client_name ?? '').trim(), ctx)
      if (b.risk_rating) updateRecord(getDef('parties'), partyId, { risk_rating: b.risk_rating }, ctx)
      return createRecord(getDef('kyc_checks'), { ...b, party_id: partyId }, ctx)
    })
    reply.code(201)
    return { ok: true, check: rec }
  })

  app.get('/api/compliance/aml', async req => {
    need(req, 'compliance', 'view')
    const reports = q.all(`SELECT * FROM aml_reports WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 200`)
    return { ok: true, reports }
  })

  app.post('/api/compliance/aml', async (req, reply) => {
    need(req, 'compliance', 'create')
    const rec = createRecord(getDef('aml_reports'), body(req), reqCtx(req))
    reply.code(201)
    return { ok: true, report: rec }
  })

  app.get('/api/compliance/aml/:id/goaml-xml', async (req, reply) => {
    need(req, 'compliance', 'view')
    const id = idOf((req.params as { id: string }).id)
    const rep = q.get<any>(`SELECT * FROM aml_reports WHERE id = ? AND deleted_at IS NULL`, id)
    if (!rep) throw bad('AML report not found')
    const xml = generateGoAmlXml({
      reportId: String(rep.report_no || `AML-${rep.id}`),
      subjectName: String(rep.subject_name || 'Mortgage Applicant'),
      reason: String(rep.narrative || rep.summary || 'Suspicious Activity Filing (goAML UAE)'),
    })
    reply.header('content-type', 'application/xml; charset=utf-8')
    return xml
  })

  app.get('/api/compliance/calendar', async req => {
    need(req, 'compliance', 'view')
    const today = todayStr()
    const year = today.slice(0, 4)
    const statutoryDates = [
      { code: 'DET-LIC', title: 'Dubai DET Commercial Licence Renewal (1193921)', authority: 'Dubai DET', frequency: 'Annual', nextDate: `${year}-12-31` },
      { code: 'CBUAE-AML', title: 'FIU UAE goAML Annual Compliance Review', authority: 'UAE FIU', frequency: 'Annual', nextDate: `${year}-12-15` },
      { code: 'FTA-VAT', title: 'FTA VAT 201 Quarterly Return Filing', authority: 'FTA UAE', frequency: 'Quarterly', nextDate: `${year}-12-28` },
      { code: 'MOF-PINT', title: 'UAE MoF PINT AE B2B E-Invoicing Readiness', authority: 'MoF UAE', frequency: 'Milestone', nextDate: '2026-07-01' },
      { code: 'MOHRE-WPS', title: 'MOHRE Monthly Wage Protection System (.SIF)', authority: 'MOHRE', frequency: 'Monthly', nextDate: `${today.slice(0, 7)}-28` },
    ]
    return { ok: true, today, calendar: statutoryDates }
  })
}
