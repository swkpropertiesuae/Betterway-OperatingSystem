import * as Location from 'expo-location';
import { useEffect, useRef, useState } from 'react';
import { Alert, FlatList, Linking, View } from 'react-native';

import { Badge, Button, Card, Chip, EmptyState, ErrorBanner, Field, Row, success, Txt, warn } from '@/components/ui';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { startFieldTracking, stopFieldTracking } from '@/lib/field-tracking';
import { distanceMeters } from '@/lib/geofence';
import { timeAgo } from '@/lib/format';
import { space, useTheme } from '@/lib/theme';
import { useApi } from '@/lib/use-api';

// Same purposes as the web Field GPS page (src/app/os/field-gps/page.tsx).
const PURPOSES = ['DLD Trustee Transfer', 'Bank Valuation Inspection', 'Bank RM / FOL Signing', 'Developer NOC / SOA Office', 'VIP Client Home Visit'];
// 2-minute GPS cadence is set in the background location task (field-tracking.ts).

interface Visit {
  id: string;
  user_id: string;
  user_name: string;
  purpose: string;
  destination_label: string;
  status: 'ACTIVE' | 'SOS' | 'COMPLETED' | string;
  start_lat: number;
  start_lng: number;
  last_lat: number;
  last_lng: number;
  outcome_notes: string;
  started_at: string;
  ended_at: string | null;
}

async function here(balanced = false) {
  const perm = await Location.requestForegroundPermissionsAsync();
  if (!perm.granted) throw new Error('Location permission is needed for field duty.');
  const p = await Location.getCurrentPositionAsync({
    accuracy: balanced ? Location.Accuracy.Balanced : Location.Accuracy.High,
  });
  return { lat: p.coords.latitude, lng: p.coords.longitude, accuracyM: Math.round(p.coords.accuracy ?? 15) };
}

export default function FieldDuty() {
  const t = useTheme();
  const { user } = useAuth();
  const { data, error, reload, refreshing, refresh } = useApi<{ visits: Visit[] }>('/field-gps', { pollMs: 30_000 });
  const visits = data?.visits ?? [];
  const mine = visits.find((v) => v.user_id === user?.id && (v.status === 'ACTIVE' || v.status === 'SOS'));
  const [purpose, setPurpose] = useState(PURPOSES[0]);
  const [destination, setDestination] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  // Keep live location on for the whole visit (background too, behind a foreground-service notice),
  // and turn it off once no visit is active. Wait for the first load so we don't stop a tracker the
  // check-in just started; act only on real transitions, and never stop on unmount (survives leaving).
  const activeVisitId = mine?.id ?? null;
  const trackedVisit = useRef<string | null>(null);
  useEffect(() => {
    if (!data && !error) return; // still loading: server state unknown
    if (activeVisitId === trackedVisit.current) return;
    trackedVisit.current = activeVisitId;
    if (activeVisitId) void startFieldTracking(activeVisitId);
    else void stopFieldTracking();
  }, [data, error, activeVisitId]);

  const run = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label);
    try {
      await fn();
      success();
      reload();
    } catch (e) {
      warn();
      Alert.alert('Field duty', (e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const start = () =>
    run('start', async () => {
      const g = await here();
      await api('/field-gps', { body: { purpose, destinationLabel: destination.trim() || purpose, ...g } });
      setDestination('');
    });
  const pin = () => mine && run('pin', async () => api('/field-gps', { body: { action: 'waypoint', visitId: mine.id, ...(await here()), note: 'Manual check-in' } }));
  const end = () => mine && run('end', () => api('/field-gps', { body: { action: 'end', visitId: mine.id, outcomeNotes: notes.trim() || 'Visit completed' } }).then(() => setNotes('')));
  const sos = () =>
    mine &&
    Alert.alert('Send SOS?', 'Owners and admin are alerted with your live location.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Send SOS', style: 'destructive', onPress: () => void run('sos', () => api('/field-gps', { body: { action: 'sos', visitId: mine.id, reason: 'Field emergency SOS from mobile app' } })) },
    ]);

  const others = visits.filter((v) => v.id !== mine?.id);

  return (
    <FlatList
      style={{ flex: 1, backgroundColor: t.bg }}
      data={others}
      keyExtractor={(v) => v.id}
      refreshing={refreshing}
      onRefresh={refresh}
      contentContainerStyle={{ padding: space.xl, gap: space.sm, paddingBottom: 60 }}
      ListHeaderComponent={
        <View style={{ gap: space.lg, marginBottom: space.md }}>
          {error ? <ErrorBanner message={error.message} onRetry={reload} /> : null}
          {mine ? (
            <Card style={{ gap: space.md, borderColor: mine.status === 'SOS' ? t.danger : t.primary }}>
              <Row style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: space.xs }}>
                <Txt variant="h2" style={{ flex: 1, minWidth: 160 }}>{mine.purpose}</Txt>
                <Badge label={mine.status === 'SOS' ? 'SOS sent' : 'On visit'} tone={mine.status === 'SOS' ? 'danger' : 'success'} />
              </Row>
              <Txt tone="muted">
                {mine.destination_label} · started {timeAgo(mine.started_at)} ·{' '}
                {distanceMeters({ latitude: mine.start_lat, longitude: mine.start_lng }, { latitude: mine.last_lat, longitude: mine.last_lng })} m from start
              </Txt>
              <Field label="Outcome notes" value={notes} onChangeText={setNotes} multiline maxLength={2000} placeholder="e.g. FOL signed, valuer met, NOC collected" />
              <Row style={{ gap: space.sm, flexWrap: 'wrap' }}>
                <Button small kind="secondary" icon="pin" title="Pin location" style={{ flex: 1, minWidth: 130 }} loading={busy === 'pin'} onPress={pin} />
                <Button small icon="checkCircle" title="End visit" style={{ flex: 1, minWidth: 130 }} loading={busy === 'end'} onPress={end} />
              </Row>
              <Button kind="danger" icon="warning" title="SOS" loading={busy === 'sos'} onPress={sos} />
            </Card>
          ) : (
            <Card style={{ gap: space.md }}>
              <Txt variant="h2">Start a field visit</Txt>
              <Row style={{ gap: space.sm, flexWrap: 'wrap' }}>
                {PURPOSES.map((p) => (
                  <Chip key={p} label={p} selected={purpose === p} onPress={() => setPurpose(p)} />
                ))}
              </Row>
              <Field label="Where" value={destination} onChangeText={setDestination} placeholder="e.g. ENBD Deira branch, DLD Trustee Al Barsha" maxLength={200} />
              <Button title="Start visit (GPS pinned)" icon="pin" loading={busy === 'start'} onPress={start} />
            </Card>
          )}
          {others.length ? (
            <Txt variant="label" tone="muted">
              {user?.isOwner ? 'Team visits' : 'My recent visits'}
            </Txt>
          ) : null}
        </View>
      }
      ListEmptyComponent={data ? <EmptyState icon="pin" title="No field visits yet" /> : undefined}
      renderItem={({ item: v }) => (
        <Card
          onPress={() => {
            if (Number.isFinite(v.last_lat) && Number.isFinite(v.last_lng)) {
              void Linking.openURL(`https://maps.google.com/?q=${encodeURIComponent(`${v.last_lat},${v.last_lng}`)}`);
            }
          }}>
          <Row style={{ alignItems: 'flex-start' }}>
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Txt variant="bodyStrong">
                {v.user_name} · {v.purpose}
              </Txt>
              <Txt variant="caption" tone="muted" numberOfLines={2}>
                {v.destination_label} · {timeAgo(v.started_at)}
                {v.outcome_notes ? ` · ${v.outcome_notes}` : ''}
              </Txt>
            </View>
            <Badge label={v.status} tone={v.status === 'SOS' ? 'danger' : v.status === 'ACTIVE' ? 'success' : 'neutral'} />
          </Row>
        </Card>
      )}
    />
  );
}
