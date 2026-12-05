import { useCallback, useEffect, useRef, useState } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  SafeAreaView,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';
import {
  CONFLICT_MESSAGE,
  inventoryNumber,
  validateChange,
  type InventoryChange,
} from './src/inventory';
import {
  discardLocalChange,
  listChanges,
  saveChange,
  syncRepository,
  type StoredChange,
} from './src/queue';
import { synchronize } from './src/sync';
import {
  findItem,
  loadConnection,
  makeTransport,
  saveConnection,
  validateConnection,
  verifyConnection,
  type Connection,
  type LookupResult,
} from './src/demoTransport';
import { showAlert, showConfirm } from './src/ui';
import { WebQrScanner } from './src/WebQrScanner';

const initial: InventoryChange = { number: '', name: '', quantity: '', location: '', note: '' };
const statusText: Record<string, string> = {
  local: '전송 전',
  sending: '전송 확인 중',
  accepted: 'PC 처리 대기',
  done: '엑셀 반영 완료',
  failed: '확인요망 / 실패',
};

export default function App() {
  const [form, setForm] = useState<InventoryChange>(initial);
  const [screen, setScreen] = useState<'entry' | 'history' | 'settings'>('entry');
  const [records, setRecords] = useState<StoredChange[]>([]);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const syncing = useRef(false);
  const activeConnection = useRef<Connection | null>(null);

  const [serverUrl, setServerUrl] = useState('');
  const [serverCode, setServerCode] = useState('');
  const [connectionState, setConnectionState] = useState('서버 연결 설정 전');
  const [connectionMode, setConnectionMode] = useState<string>('');
  const [connected, setConnected] = useState(false);

  const [lookupResult, setLookupResult] = useState<LookupResult | null>(null);
  const [searching, setSearching] = useState(false);
  const lookupSequence = useRef(0);

  const [scanning, setScanning] = useState(false);
  const scannedOnce = useRef(false);
  const [permission, requestPermission] = useCameraPermissions();

  const refresh = useCallback(async () => {
    try {
      setRecords(await listChanges());
    } catch {
      showAlert('저장 내역 오류', '기기에 저장된 기록을 읽지 못했습니다. 다시 실행해 주세요.');
    }
  }, []);

  const runSync = useCallback(
    async (connection: Connection | null, announce = false) => {
      if (!connection || syncing.current) return;
      syncing.current = true;
      try {
        const verified = await verifyConnection(connection);
        setConnected(true);
        setConnectionMode(verified.mode);
        setConnectionState(
          verified.mode === 'google-apps-script'
            ? '구글 시트(Apps Script) 연결됨 (LTE/5G 사용 가능)'
            : verified.mode === 'cloud-relay'
              ? '원격 HTTPS 중계 연결됨 (모바일 데이터 사용 가능)'
              : '로컬 테스트 PC 서버 연결됨',
        );
        await synchronize(syncRepository, makeTransport(connection));
        await refresh();
        if (announce) showAlert('동기화 완료', '전송 및 PC 엑셀 반영 결과를 처리 내역에서 확인하세요.');
      } catch (error) {
        setConnected(false);
        setConnectionState('서버 연결 안 됨 · 기기에 안전 보관 중');
        if (announce) {
          showAlert('연결 확인', error instanceof Error ? error.message : '서버 연결을 확인해 주세요.');
        }
      } finally {
        syncing.current = false;
      }
    },
    [refresh],
  );

  useEffect(() => {
    let mounted = true;
    void refresh();
    void loadConnection()
      .then(connection => {
        if (!mounted || !connection) return;
        activeConnection.current = connection;
        setServerUrl(connection.url);
        setServerCode(connection.code);
        void runSync(connection);
      })
      .catch(() => {
        if (mounted) setConnectionState('연결 설정을 읽지 못했습니다');
      });
    const timer = setInterval(() => void runSync(activeConnection.current), 10_000);
    return () => {
      mounted = false;
      clearInterval(timer);
    };
  }, [refresh, runSync]);

  async function connect() {
    try {
      const connection = validateConnection(serverUrl, serverCode);
      const verified = await verifyConnection(connection);
      await saveConnection(connection);
      activeConnection.current = connection;
      setConnected(true);
      setConnectionMode(verified.mode);
      setConnectionState(
        verified.mode === 'google-apps-script'
          ? '구글 시트(Apps Script) 연결됨 (LTE/5G 사용 가능)'
          : verified.mode === 'cloud-relay'
            ? '원격 HTTPS 중계 연결됨 (모바일 데이터 사용 가능)'
            : '로컬 테스트 PC 서버 연결됨',
      );
      setScreen('entry');
      showAlert('연결 완료', '재고관리 서버에 연결되었습니다.');
      void runSync(connection);
    } catch (error) {
      showAlert('연결 실패', error instanceof Error ? error.message : '주소와 연결 코드를 확인하세요.');
    }
  }

  async function lookup(value: string) {
    const requestSeq = ++lookupSequence.current;
    setLookupResult(null);
    setSearching(true);
    try {
      const normalized = inventoryNumber(value);
      setForm(old => ({ ...old, number: normalized }));
      if (!activeConnection.current) {
        throw new Error('먼저 [서버 연결] 탭에서 연결을 설정하세요.');
      }
      const res = await findItem(activeConnection.current, normalized);
      if (requestSeq !== lookupSequence.current) return;
      setLookupResult(res);
      if (res.status === 'found') {
        // Fill exact registered Full inventory number so PC updates unambiguously
        setForm(old => ({ ...old, number: res.item.number }));
      } else if (res.status === 'conflict') {
        showAlert('재고번호 확인요망', res.message || CONFLICT_MESSAGE);
      }
    } catch (error) {
      if (requestSeq === lookupSequence.current) {
        showAlert('재고 검색', error instanceof Error ? error.message : '재고번호를 확인하세요.');
      }
    } finally {
      if (requestSeq === lookupSequence.current) setSearching(false);
    }
  }

  async function scan() {
    if (Platform.OS === 'web') {
      scannedOnce.current = false;
      setScanning(true);
      return;
    }
    const result = permission?.granted ? permission : await requestPermission();
    if (!result.granted) {
      showAlert('카메라 권한 필요', 'QR코드를 읽으려면 카메라 접근을 허용해 주세요.');
      return;
    }
    scannedOnce.current = false;
    setScanning(true);
  }

  function scanned(data: string) {
    if (scannedOnce.current) return;
    scannedOnce.current = true;
    setScanning(false);
    try {
      const number = inventoryNumber(data);
      setForm(old => ({ ...old, number }));
      void lookup(number);
    } catch {
      showAlert('재고번호 확인', 'QR코드에서 재고번호를 읽지 못했습니다. 재고번호를 직접 입력해 주세요.');
    }
  }

  async function save() {
    if (saving.current) return;
    if (lookupResult?.status === 'conflict') {
      showAlert('반영 불가 · 확인요망', CONFLICT_MESSAGE);
      return;
    }
    if (lookupResult?.status === 'ambiguous') {
      showAlert('재고번호 확인', lookupResult.message);
      return;
    }

    saving.current = true;
    setBusy(true);
    try {
      const mode = lookupResult?.status === 'new_item' ? 'new_item' : 'update';
      const change = validateChange(form, mode);
      await saveChange(change);
      setForm(initial);
      setLookupResult(null);
      lookupSequence.current++;
      await refresh();
      showAlert(
        mode === 'new_item' ? '초도품 등록 요청 저장됨' : '변경 요청 저장됨',
        'PC 엑셀 반영 결과는 [처리 내역] 탭에서 확인하세요.',
      );
      void runSync(activeConnection.current);
    } catch (error) {
      showAlert('저장할 수 없음', error instanceof Error ? error.message : '입력 내용을 확인해 주세요.');
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  function discard(record: StoredChange) {
    showConfirm('저장 내역 삭제', '아직 전송되지 않은 기록을 기기에서 삭제할까요?', async () => {
      try {
        if (!(await discardLocalChange(record.id))) {
          showAlert('삭제할 수 없음', '이미 전송되었거나 존재하지 않는 기록입니다.');
        }
        await refresh();
      } catch {
        showAlert('삭제할 수 없음', '저장 내역을 다시 확인해 주세요.');
      }
    });
  }

  const isNewItem = lookupResult?.status === 'new_item';
  const isConflict = lookupResult?.status === 'conflict';

  function field(
    label: string,
    key: keyof InventoryChange,
    placeholder: string,
    options?: { multiline?: boolean; required?: boolean },
  ) {
    return (
      <View style={styles.field} key={key}>
        <Text style={styles.label}>
          {label}
          {options?.required ? <Text style={styles.req}> *필수</Text> : null}
        </Text>
        <TextInput
          accessibilityLabel={label}
          testID={`field-${key}`}
          autoCapitalize={key === 'number' ? 'characters' : 'none'}
          autoCorrect={false}
          style={[styles.input, options?.multiline && styles.multiline]}
          placeholder={placeholder}
          placeholderTextColor="#8b9a9f"
          multiline={options?.multiline}
          value={form[key]}
          onChangeText={value => setForm(old => ({ ...old, [key]: value }))}
        />
      </View>
    );
  }

  if (scanning) {
    if (Platform.OS === 'web') {
      return <WebQrScanner onScanned={scanned} onClose={() => setScanning(false)} />;
    }
    return (
      <SafeAreaView style={styles.scanner}>
        <View style={styles.scannerHeader}>
          <Text style={styles.scannerTitle}>재고 QR코드 스캔</Text>
          <Pressable accessibilityRole="button" onPress={() => setScanning(false)}>
            <Text style={styles.close}>닫기</Text>
          </Pressable>
        </View>
        <CameraView
          style={styles.camera}
          facing="back"
          barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
          onBarcodeScanned={({ data }) => scanned(data)}
        />
        <Text style={styles.scannerHelp}>제품 라벨의 QR코드를 화면 중앙에 맞춰 주세요.</Text>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safe}>
      <StatusBar barStyle="dark-content" />
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.flex}>
        <ScrollView contentContainerStyle={styles.page} keyboardShouldPersistTaps="handled">
          <View style={styles.header}>
            <View>
              <Text style={styles.eyebrow}>PTR INVENTORY</Text>
              <Text style={styles.title}>재고 관리</Text>
            </View>
            <View style={[styles.badge, connected && styles.badgeOn]}>
              <Text style={[styles.badgeText, connected && styles.badgeTextOn]}>
                {connected
                  ? connectionMode === 'google-apps-script'
                    ? '구글연동'
                    : connectionMode === 'cloud-relay'
                      ? 'LTE/원격'
                      : '로컬연동'
                  : '오프라인'}
              </Text>
            </View>
          </View>

          <View style={styles.notice}>
            <Text style={styles.noticeTitle}>{connectionState}</Text>
            <Text style={styles.noticeBody}>
              {connected
                ? '앱에서 저장하면 PC 재고관리 프로그램이 엑셀 대장에 자동 반영하고 이력을 기록합니다.'
                : '연결되지 않아도 기기에 안전하게 보관되며, 연결되면 자동으로 PC에 전송됩니다.'}
            </Text>
          </View>

          <View style={styles.tabs}>
            <Pressable style={[styles.tab, screen === 'entry' && styles.tabActive]} onPress={() => setScreen('entry')}>
              <Text style={[styles.tabText, screen === 'entry' && styles.tabTextActive]}>수정 · 초도품</Text>
            </Pressable>
            <Pressable
              style={[styles.tab, screen === 'history' && styles.tabActive]}
              onPress={() => {
                setScreen('history');
                void refresh();
              }}
            >
              <Text style={[styles.tabText, screen === 'history' && styles.tabTextActive]}>
                처리 내역 {records.length}
              </Text>
            </Pressable>
            <Pressable
              style={[styles.tab, screen === 'settings' && styles.tabActive]}
              onPress={() => setScreen('settings')}
            >
              <Text style={[styles.tabText, screen === 'settings' && styles.tabTextActive]}>서버 연결</Text>
            </Pressable>
          </View>

          {screen === 'entry' ? (
            <View style={styles.card}>
              <Text style={styles.cardTitle}>{isNewItem ? '초도품 신규 등록' : '재고 검색 및 수정'}</Text>
              <Text style={styles.subtitle}>
                {isNewItem
                  ? '미등록 품목입니다. Full 재고번호, 정확한 품명, 위치, 수량을 모두 입력하세요.'
                  : '재고번호 입력 후 [검색]하거나 [QR 스캔]으로 제품을 찾으세요.'}
              </Text>

              <View style={styles.numberHeading}>
                <Text style={styles.label}>
                  재고번호{isNewItem ? <Text style={styles.req}> *Full 번호 필수</Text> : null}
                </Text>
                <View style={styles.actions}>
                  <Pressable testID="search-item" onPress={() => void lookup(form.number)} style={styles.qrButton}>
                    <Text style={styles.qrText}>{searching ? '검색 중…' : '검색'}</Text>
                  </Pressable>
                  <Pressable testID="scan-qr" onPress={() => void scan()} style={styles.qrButton}>
                    <Text style={styles.qrText}>▣ QR 스캔</Text>
                  </Pressable>
                </View>
              </View>

              <TextInput
                accessibilityLabel="재고번호"
                testID="field-number"
                autoCapitalize="characters"
                autoCorrect={false}
                style={styles.input}
                placeholder="Full 재고번호(예: 1005-013945196) 또는 끝 9자리"
                placeholderTextColor="#8b9a9f"
                value={form.number}
                onChangeText={value => {
                  lookupSequence.current++;
                  setLookupResult(null);
                  setForm(old => ({ ...old, number: value }));
                }}
              />

              {lookupResult?.status === 'found' && (
                <View style={styles.itemCard}>
                  <View style={styles.itemHeaderRow}>
                    <Text style={styles.itemBadge}>현재 재고 조회 결과</Text>
                    <Text style={styles.itemDate}>확인날짜: {lookupResult.item.date || '미기재'}</Text>
                  </View>
                  <Text style={styles.itemName}>{lookupResult.item.name}</Text>
                  <Text style={styles.itemNumber}>Full 번호: {lookupResult.item.number}</Text>
                  <View style={styles.statGrid}>
                    <View style={styles.statBox}>
                      <Text style={styles.statLabel}>현재 수량</Text>
                      <Text style={styles.statValQty}>{lookupResult.item.quantity ?? '미기재'}</Text>
                    </View>
                    <View style={styles.statBox}>
                      <Text style={styles.statLabel}>완제품 위치</Text>
                      <Text style={styles.statVal}>{lookupResult.item.location || '미기재'}</Text>
                    </View>
                    <View style={styles.statBox}>
                      <Text style={styles.statLabel}>반제품 위치</Text>
                      <Text style={styles.statVal}>{lookupResult.item.semi_location || '미기재'}</Text>
                    </View>
                  </View>
                  {!!lookupResult.item.note && (
                    <Text style={styles.itemNote}>비고: {lookupResult.item.note}</Text>
                  )}
                </View>
              )}

              {lookupResult?.status === 'conflict' && (
                <View style={styles.conflictCard}>
                  <Text style={styles.conflictTitle}>⚠ 확인요망 (최신화 차단)</Text>
                  <Text style={styles.conflictBody}>{lookupResult.message || CONFLICT_MESSAGE}</Text>
                  {!!lookupResult.candidates?.length && (
                    <Text style={styles.conflictSub}>
                      기존 등록 번호:{' '}
                      {lookupResult.candidates.map(c => `${c.number} (${c.name})`).join(', ')}
                    </Text>
                  )}
                </View>
              )}

              {lookupResult?.status === 'ambiguous' && (
                <View style={styles.conflictCard}>
                  <Text style={styles.conflictTitle}>⚠ 중복 번호 확인</Text>
                  <Text style={styles.conflictBody}>{lookupResult.message}</Text>
                </View>
              )}

              {lookupResult?.status === 'new_item' && (
                <View style={styles.newCard}>
                  <Text style={styles.newTitle}>신규 초도품 감지</Text>
                  <Text style={styles.newBody}>
                    엑셀 재고관리대장에 없는 재고번호입니다. 아래 항목 중 Full 재고번호, 정확한 품명, 위치, 수량을 모두 입력하면 초도품으로 등록됩니다.
                  </Text>
                </View>
              )}

              {field('품명', 'name', isNewItem ? '정확한 품명 입력 (필수)' : '변경할 품명 (유지 시 비워두기)', {
                required: isNewItem,
              })}

              {field(
                '수량',
                'quantity',
                isNewItem ? '초기 수량 숫자 입력 (예: 10)' : '예: 5 (설정), +5 (추가), -5 (차감)',
                { required: isNewItem },
              )}

              {!isNewItem && (
                <View style={styles.quickRow}>
                  {['-5', '-1', '+1', '+5', '+10'].map(v => (
                    <Pressable
                      key={v}
                      style={styles.quickBtn}
                      onPress={() => setForm(old => ({ ...old, quantity: v }))}
                    >
                      <Text style={styles.quickBtnText}>{v}</Text>
                    </Pressable>
                  ))}
                </View>
              )}
              <Text style={styles.helper}>
                {isNewItem
                  ? '초도품 수량은 +, - 부호 없는 숫자로 입력하세요.'
                  : '숫자는 직접 설정 · +와 -는 현재 수량에서 추가 또는 차감'}
              </Text>

              {field('완제품 위치', 'location', isNewItem ? '완제품 위치 입력 (필수)' : '변경할 완제품 위치', {
                required: isNewItem,
              })}
              {field('비고', 'note', '특이사항 / 비고 (선택)', { multiline: true })}

              <Pressable
                accessibilityRole="button"
                testID="save-change"
                disabled={busy || isConflict}
                style={[styles.primary, (busy || isConflict) && styles.disabled]}
                onPress={() => void save()}
              >
                <Text style={styles.primaryText}>
                  {busy
                    ? '저장 중…'
                    : isConflict
                      ? '재고번호 충돌 · 등록/수정 불가'
                      : isNewItem
                        ? '초도품 신규 등록 요청'
                        : '변경 요청 저장'}
                </Text>
              </Pressable>
            </View>
          ) : screen === 'history' ? (
            <View style={styles.card}>
              <Text style={styles.cardTitle}>처리 내역</Text>
              <Text style={styles.subtitle}>
                PC 프로그램에서 엑셀 반영이 완료되면 ‘엑셀 반영 완료’로 표시됩니다.
              </Text>
              <Pressable style={styles.qrButton} onPress={() => void runSync(activeConnection.current, true)}>
                <Text style={styles.qrText}>지금 동기화 확인</Text>
              </Pressable>
              {!records.length ? (
                <Text style={styles.empty}>저장된 내역이 없습니다.</Text>
              ) : (
                records.map(record => {
                  const isErr = record.status === 'failed';
                  return (
                    <View style={styles.record} key={record.id}>
                      <View style={styles.recordTop}>
                        <Text style={styles.recordNumber}>{record.number}</Text>
                        <Text
                          style={[
                            styles.recordStatus,
                            record.status === 'done' && styles.statusDone,
                            isErr && styles.statusFail,
                          ]}
                        >
                          {statusText[record.status] || '상태 확인 필요'}
                        </Text>
                      </View>
                      <Text style={styles.recordInfo}>
                        {[record.name, record.quantity && `수량 ${record.quantity}`, record.location]
                          .filter(Boolean)
                          .join('  ·  ') || '비고 변경'}
                      </Text>
                      {!!record.message && (
                        <Text style={[styles.recordMsg, isErr && styles.recordMsgErr]}>{record.message}</Text>
                      )}
                      <Text style={styles.recordDate}>
                        {new Date(record.createdAt).toLocaleString('ko-KR')}
                      </Text>
                      {record.status === 'local' && (
                        <Pressable accessibilityRole="button" onPress={() => discard(record)}>
                          <Text style={styles.discard}>전송 전 기록 삭제</Text>
                        </Pressable>
                      )}
                    </View>
                  );
                })
              )}
            </View>
          ) : (
            <View style={styles.card}>
              <Text style={styles.cardTitle}>재고 서버 연결</Text>
              <Text style={styles.subtitle}>
                구글 Apps Script 웹 앱 URL(https://script.google.com/macros/...) 또는 로컬 테스트 주소를 입력하세요.
              </Text>
              <Text style={styles.label}>서버 / Apps Script 주소</Text>
              <TextInput
                accessibilityLabel="서버 주소"
                testID="server-url"
                autoCapitalize="none"
                autoCorrect={false}
                style={styles.input}
                placeholder="https://script.google.com/macros/s/.../exec"
                placeholderTextColor="#8b9a9f"
                value={serverUrl}
                onChangeText={setServerUrl}
              />
              <View style={styles.field}>
                <Text style={styles.label}>앱 연결 코드 (인증 토큰)</Text>
                <TextInput
                  accessibilityLabel="연결 코드"
                  testID="server-code"
                  autoCapitalize="none"
                  autoCorrect={false}
                  secureTextEntry
                  style={styles.input}
                  placeholder="8자리 이상 연결 코드"
                  placeholderTextColor="#8b9a9f"
                  value={serverCode}
                  onChangeText={setServerCode}
                />
              </View>
              <Pressable
                accessibilityRole="button"
                testID="connect-pc"
                style={styles.primary}
                onPress={() => void connect()}
              >
                <Text style={styles.primaryText}>연결 확인 및 저장</Text>
              </Pressable>
            </View>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  safe: { flex: 1, backgroundColor: '#f3f7f8' },
  page: { padding: 20, paddingBottom: 48, maxWidth: 620, width: '100%', alignSelf: 'center' },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 8, marginBottom: 18 },
  eyebrow: { color: '#087c78', fontSize: 11, fontWeight: '800', letterSpacing: 2 },
  title: { color: '#12303a', fontSize: 28, fontWeight: '800', marginTop: 3 },
  badge: { backgroundColor: '#e5e9ec', borderRadius: 20, paddingVertical: 6, paddingHorizontal: 12 },
  badgeOn: { backgroundColor: '#ddf3ee' },
  badgeText: { color: '#5c6f74', fontWeight: '700', fontSize: 12 },
  badgeTextOn: { color: '#0b6e68' },
  notice: { backgroundColor: '#e8f3f1', borderLeftColor: '#0b8580', borderLeftWidth: 4, borderRadius: 12, padding: 14, marginBottom: 18 },
  noticeTitle: { color: '#124c4a', fontWeight: '800', marginBottom: 4, fontSize: 14 },
  noticeBody: { color: '#436a69', lineHeight: 19, fontSize: 12.5 },
  tabs: { flexDirection: 'row', padding: 4, borderRadius: 12, backgroundColor: '#e3ebed', marginBottom: 16 },
  tab: { flex: 1, alignItems: 'center', padding: 11, borderRadius: 9 },
  tabActive: { backgroundColor: '#fff' },
  tabText: { color: '#627a80', fontWeight: '700', fontSize: 13 },
  tabTextActive: { color: '#123b42' },
  card: { padding: 20, borderRadius: 18, backgroundColor: '#fff', borderColor: '#e6eff0', borderWidth: 1 },
  cardTitle: { fontSize: 19, fontWeight: '800', color: '#17363d' },
  subtitle: { color: '#70858a', marginTop: 6, marginBottom: 20, fontSize: 13, lineHeight: 19 },
  numberHeading: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 7 },
  label: { color: '#29464d', fontSize: 14, fontWeight: '700', marginBottom: 7 },
  req: { color: '#c2410c', fontSize: 12, fontWeight: '800' },
  qrButton: { borderColor: '#b8d9d5', borderWidth: 1, borderRadius: 9, paddingHorizontal: 12, paddingVertical: 7, alignSelf: 'flex-start' },
  qrText: { color: '#087c78', fontWeight: '800', fontSize: 13 },
  actions: { flexDirection: 'row', gap: 8 },
  itemCard: { backgroundColor: '#edf8f5', borderLeftColor: '#0b8580', borderLeftWidth: 4, padding: 14, borderRadius: 12, marginTop: 12 },
  itemHeaderRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 },
  itemBadge: { color: '#0b7a74', fontSize: 11.5, fontWeight: '800' },
  itemDate: { color: '#456b67', fontSize: 11.5, fontWeight: '700' },
  itemName: { color: '#154942', fontWeight: '800', fontSize: 16.5 },
  itemNumber: { color: '#39615c', fontSize: 12, marginTop: 2, fontWeight: '600' },
  statGrid: { flexDirection: 'row', gap: 8, marginTop: 10 },
  statBox: { flex: 1, backgroundColor: '#ffffff', borderRadius: 9, paddingVertical: 8, paddingHorizontal: 8, borderColor: '#cfe4df', borderWidth: 1 },
  statLabel: { color: '#5c7c78', fontSize: 10.5, fontWeight: '700' },
  statValQty: { color: '#087c78', fontSize: 16, fontWeight: '800', marginTop: 3 },
  statVal: { color: '#153a40', fontSize: 12.5, fontWeight: '800', marginTop: 4 },
  itemNote: { color: '#39615c', marginTop: 9, fontSize: 12, lineHeight: 17 },
  itemInfo: { color: '#39615c', marginTop: 5, fontSize: 12.5, lineHeight: 19 },
  conflictCard: { backgroundColor: '#fef2f2', borderLeftColor: '#b91c1c', borderLeftWidth: 4, padding: 13, borderRadius: 10, marginTop: 12 },
  conflictTitle: { color: '#991b1b', fontWeight: '800', fontSize: 14, marginBottom: 4 },
  conflictBody: { color: '#b91c1c', fontWeight: '700', fontSize: 13.5, lineHeight: 20 },
  conflictSub: { color: '#7f1d1d', fontSize: 12, marginTop: 6, lineHeight: 18 },
  newCard: { backgroundColor: '#fffbeb', borderLeftColor: '#d97706', borderLeftWidth: 4, padding: 13, borderRadius: 10, marginTop: 12 },
  newTitle: { color: '#92400e', fontWeight: '800', fontSize: 14, marginBottom: 4 },
  newBody: { color: '#78350f', fontSize: 12.5, lineHeight: 19 },
  field: { marginTop: 17 },
  input: { backgroundColor: '#f9fbfb', borderColor: '#d6e2e3', borderWidth: 1, borderRadius: 10, paddingHorizontal: 13, paddingVertical: 11, fontSize: 15, color: '#18363c', minHeight: 48 },
  multiline: { minHeight: 76, textAlignVertical: 'top' },
  quickRow: { flexDirection: 'row', gap: 8, marginTop: 9 },
  quickBtn: { flex: 1, backgroundColor: '#edf5f6', borderRadius: 8, paddingVertical: 8, alignItems: 'center', borderColor: '#cfe0e2', borderWidth: 1 },
  quickBtnText: { color: '#164d54', fontWeight: '800', fontSize: 13 },
  helper: { color: '#788b8e', fontSize: 12, marginTop: 6 },
  primary: { backgroundColor: '#087c78', borderRadius: 11, padding: 15, marginTop: 22, alignItems: 'center' },
  primaryText: { color: '#fff', fontSize: 15, fontWeight: '800' },
  disabled: { opacity: 0.45 },
  empty: { textAlign: 'center', color: '#819397', padding: 36 },
  record: { paddingVertical: 14, borderTopColor: '#e7eeee', borderTopWidth: 1 },
  recordTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  recordNumber: { fontWeight: '800', color: '#17363d', fontSize: 15.5 },
  recordStatus: { color: '#a06617', fontSize: 12, fontWeight: '800' },
  statusDone: { color: '#15803d' },
  statusFail: { color: '#b91c1c' },
  recordInfo: { color: '#4f676c', marginTop: 6, fontSize: 13 },
  recordMsg: { color: '#1d4d49', marginTop: 5, fontSize: 12.5, fontWeight: '600', lineHeight: 18 },
  recordMsgErr: { color: '#b91c1c', fontWeight: '700' },
  recordDate: { color: '#84969a', fontSize: 11.5, marginTop: 6 },
  discard: { color: '#8d5951', marginTop: 10, fontSize: 12, fontWeight: '700' },
  scanner: { flex: 1, backgroundColor: '#102a30' },
  scannerHeader: { padding: 20, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  scannerTitle: { color: '#fff', fontWeight: '800', fontSize: 18 },
  close: { color: '#fff', padding: 7, fontWeight: '700' },
  camera: { flex: 1 },
  scannerHelp: { color: '#fff', textAlign: 'center', padding: 22 },
});
