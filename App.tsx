import { useCallback, useEffect, useRef, useState } from 'react';
import {
  KeyboardAvoidingView,
  Modal,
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
  extractQrInventoryNumber,
  formatDisplayNote,
  formatLocation,
  inventoryNumber,
  parseInventoryNumber,
  parseSearchQuery,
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
  searchItems,
  validateConnection,
  verifyConnection,
  type Connection,
  type InventoryItem,
  type LookupResult,
  type SearchResult,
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

type ScreenTab = 'search' | 'edit' | 'settings';
type UnregisteredStep = 'none' | 'confirm' | 'guide';

export default function App() {
  const [screen, setScreen] = useState<ScreenTab>('search');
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

  // [재고 검색] state
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResult, setSearchResult] = useState<SearchResult | null>(null);
  const [searchBusy, setSearchBusy] = useState(false);
  const searchSequence = useRef(0);

  // [재고 수정] state
  const [form, setForm] = useState<InventoryChange>(initial);
  const [lookupResult, setLookupResult] = useState<LookupResult | null>(null);
  const [editSearching, setEditSearching] = useState(false);
  const [newItemConfirmed, setNewItemConfirmed] = useState(false);
  const [unregisteredStep, setUnregisteredStep] = useState<UnregisteredStep>('none');
  const lookupSequence = useRef(0);

  // QR scanner state
  const [scanningFor, setScanningFor] = useState<'search' | 'edit' | null>(null);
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
        if (announce) showAlert('동기화 완료', '전송 및 PC 엑셀 반영 결과를 아래 처리 내역에서 확인하세요.');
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
      setScreen('search');
      showAlert('연결 완료', '재고관리 서버에 연결되었습니다.');
      void runSync(connection);
    } catch (error) {
      showAlert('연결 실패', error instanceof Error ? error.message : '주소와 연결 코드를 확인하세요.');
    }
  }

  // [재고 검색]: 4+ chars partial search returning ALL matching rows
  // When triggered by QR scan and no registered item exists, runs the exact same 2-step registration prompt!
  async function runSearch(value: string, options?: { fromQr?: boolean }) {
    const reqSeq = ++searchSequence.current;
    setSearchResult(null);
    setSearchBusy(true);
    try {
      const parsed = parseSearchQuery(value);
      setSearchQuery(parsed.query);
      if (!activeConnection.current) {
        throw new Error('먼저 [서버 연결] 탭에서 연결을 설정하세요.');
      }
      const res = await searchItems(activeConnection.current, parsed.query);
      if (reqSeq !== searchSequence.current) return;
      setSearchResult(res);

      if (options?.fromQr && res.count === 0) {
        const check = await findItem(activeConnection.current, parsed.query);
        if (reqSeq !== searchSequence.current) return;
        if (check.status === 'conflict') {
          showAlert('재고번호 확인요망', check.message || CONFLICT_MESSAGE);
        } else if (check.status === 'new_item') {
          setForm({ ...initial, number: parsed.query });
          setLookupResult(check);
          setNewItemConfirmed(false);
          setUnregisteredStep('confirm');
        }
      }
    } catch (error) {
      if (reqSeq === searchSequence.current) {
        showAlert('재고 검색', error instanceof Error ? error.message : '재고번호를 확인하세요.');
      }
    } finally {
      if (reqSeq === searchSequence.current) setSearchBusy(false);
    }
  }

  // Jump from a [재고 검색] result card directly into [재고 수정]
  function openItemForEdit(item: InventoryItem) {
    lookupSequence.current++;
    setNewItemConfirmed(false);
    setUnregisteredStep('none');
    setLookupResult({ status: 'found', item });
    setForm({ number: item.number, name: '', quantity: '', location: '', note: '' });
    setScreen('edit');
  }

  // [재고 수정]: strict last-9-digit lookup; triggers 2-step modal when unregistered
  async function lookupForEdit(value: string) {
    const requestSeq = ++lookupSequence.current;
    setLookupResult(null);
    setEditSearching(true);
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
        setNewItemConfirmed(false);
        setForm(old => ({ ...old, number: res.item.number }));
      } else if (res.status === 'conflict') {
        setNewItemConfirmed(false);
        showAlert('재고번호 확인요망', res.message || CONFLICT_MESSAGE);
      } else if (res.status === 'new_item') {
        if (!newItemConfirmed) {
          setUnregisteredStep('confirm');
        }
      }
    } catch (error) {
      if (requestSeq === lookupSequence.current) {
        showAlert('재고 조회', error instanceof Error ? error.message : '재고번호를 확인하세요.');
      }
    } finally {
      if (requestSeq === lookupSequence.current) setEditSearching(false);
    }
  }

  async function openScanner(target: 'search' | 'edit') {
    if (Platform.OS === 'web') {
      scannedOnce.current = false;
      setScanningFor(target);
      return;
    }
    const result = permission?.granted ? permission : await requestPermission();
    if (!result.granted) {
      showAlert('카메라 권한 필요', 'QR코드를 읽으려면 카메라 접근을 허용해 주세요.');
      return;
    }
    scannedOnce.current = false;
    setScanningFor(target);
  }

  function handleScanned(data: string) {
    if (scannedOnce.current || !scanningFor) return;
    scannedOnce.current = true;
    const target = scanningFor;
    setScanningFor(null);
    try {
      const number = extractQrInventoryNumber(data);
      if (target === 'search') {
        setSearchQuery(number);
        void runSearch(number, { fromQr: true });
      } else {
        setNewItemConfirmed(false);
        setForm(old => ({ ...old, number }));
        void lookupForEdit(number);
      }
    } catch {
      showAlert('재고번호 확인', 'QR코드에서 재고번호 13자리를 읽지 못했습니다. 재고번호를 직접 입력해 주세요.');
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
      // Strictly require at least last 9 digits before attempting edit/registration
      const parsed = parseInventoryNumber(form.number);

      let effectiveResult: LookupResult | null = lookupResult;
      if (activeConnection.current) {
        // Verify against current server snapshot when not already resolved (or to guard against conflict)
        const needsVerify =
          !effectiveResult ||
          (newItemConfirmed && effectiveResult.status === 'new_item' && effectiveResult.parsed?.display !== parsed.display);
        if (needsVerify) {
          effectiveResult = await findItem(activeConnection.current, parsed.display);
          setLookupResult(effectiveResult);
        }
      }

      if (effectiveResult?.status === 'conflict') {
        setNewItemConfirmed(false);
        showAlert('재고번호 확인요망', effectiveResult.message || CONFLICT_MESSAGE);
        return;
      }
      if (effectiveResult?.status === 'ambiguous') {
        showAlert('재고번호 확인', effectiveResult.message);
        return;
      }
      if (effectiveResult?.status === 'new_item' && !newItemConfirmed) {
        // Unregistered item attempted -> launch exact 2-step confirmation modal!
        setUnregisteredStep('confirm');
        return;
      }

      const mode: 'update' | 'new_item' =
        effectiveResult?.status === 'new_item' || newItemConfirmed ? 'new_item' : 'update';
      const targetForm =
        mode === 'update' && effectiveResult?.status === 'found'
          ? { ...form, number: effectiveResult.item.number }
          : form;

      const change = validateChange(targetForm, mode);
      await saveChange(change);
      setForm(initial);
      setLookupResult(null);
      setNewItemConfirmed(false);
      lookupSequence.current++;
      await refresh();
      showAlert(
        mode === 'new_item' ? '신규 등록 요청 저장됨' : '재고 수정 요청 저장됨',
        'PC 엑셀 반영 결과는 아래 최근 처리 내역에서 확인하세요.',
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

  const isNewItemMode = newItemConfirmed && lookupResult?.status !== 'found';
  const isConflict = lookupResult?.status === 'conflict';

  function renderItemCard(item: InventoryItem, key: string, showEditAction = false) {
    const displayNote = formatDisplayNote(item.note);
    return (
      <View style={styles.itemCard} key={key}>
        <View style={styles.itemHeaderRow}>
          <Text style={styles.itemBadge}>재고 조회 결과</Text>
          <Text style={styles.itemDate}>확인날짜: {item.date || '없음'}</Text>
        </View>
        <Text style={styles.itemName}>{item.name || '품명 없음'}</Text>
        <Text style={styles.itemNumber}>재고번호: {item.number}</Text>
        <View style={styles.statGrid}>
          <View style={styles.statBox}>
            <Text style={styles.statLabel}>현재 수량</Text>
            <Text style={styles.statValQty}>
              {item.quantity !== null && item.quantity !== undefined && item.quantity !== ''
                ? String(item.quantity)
                : '없음'}
            </Text>
          </View>
          <View style={styles.statBox}>
            <Text style={styles.statLabel}>완제품 위치</Text>
            <Text style={styles.statVal}>{formatLocation(item.location)}</Text>
          </View>
          <View style={styles.statBox}>
            <Text style={styles.statLabel}>반제품 위치</Text>
            <Text style={styles.statVal}>{formatLocation(item.semi_location)}</Text>
          </View>
        </View>
        {!!displayNote && <Text style={styles.itemNote}>비고: {displayNote}</Text>}
        {showEditAction && (
          <Pressable
            accessibilityRole="button"
            style={styles.cardEditBtn}
            onPress={() => openItemForEdit(item)}
          >
            <Text style={styles.cardEditBtnText}>이 품목 수정하기 →</Text>
          </Pressable>
        )}
      </View>
    );
  }

  function field(
    label: string,
    key: keyof InventoryChange,
    placeholder: string,
    options?: { multiline?: boolean; required?: boolean; numeric?: boolean },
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
          keyboardType={options?.numeric ? 'numeric' : 'default'}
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

  if (scanningFor) {
    if (Platform.OS === 'web') {
      return <WebQrScanner onScanned={handleScanned} onClose={() => setScanningFor(null)} />;
    }
    return (
      <SafeAreaView style={styles.scanner}>
        <View style={styles.scannerHeader}>
          <View>
            <Text style={styles.scannerEyebrow}>SAMHO PRECISION</Text>
            <Text style={styles.scannerTitle}>
              {scanningFor === 'search' ? '재고 검색 QR 스캔' : '재고 수정 QR 스캔'}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            style={styles.closeBtn}
            onPress={() => setScanningFor(null)}
          >
            <Text style={styles.close}>닫기</Text>
          </Pressable>
        </View>
        <View style={styles.cameraWrap}>
          <CameraView
            style={styles.camera}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
            onBarcodeScanned={({ data }) => handleScanned(data)}
          />
          <View pointerEvents="none" style={styles.scanOverlay}>
            <View style={styles.scanFrame}>
              <View style={[styles.corner, styles.cornerTL]} />
              <View style={[styles.corner, styles.cornerTR]} />
              <View style={[styles.corner, styles.cornerBL]} />
              <View style={[styles.corner, styles.cornerBR]} />
            </View>
            <Text style={styles.scanGuideBadge}>재고번호 13자리 자동 추출</Text>
          </View>
        </View>
        <View style={styles.scannerFooter}>
          <Text style={styles.scannerHelp}>제품 라벨의 QR코드를 화면 중앙 사각형 안에 맞춰 주세요.</Text>
          <Text style={styles.scannerSubHelp}>영문 품명·사이즈·무게는 제외하고 재고번호 13자리만 자동 인식합니다.</Text>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safe}>
      <StatusBar barStyle="dark-content" />

      {/* 2-Step Unregistered Inventory Number Modal (works identically on Android, iOS, and Web) */}
      <Modal
        visible={unregisteredStep !== 'none'}
        transparent
        animationType="fade"
        onRequestClose={() => {
          if (unregisteredStep === 'confirm') {
            setUnregisteredStep('none');
            setLookupResult(null);
            setNewItemConfirmed(false);
          } else {
            setUnregisteredStep('none');
            setNewItemConfirmed(true);
          }
        }}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            {unregisteredStep === 'confirm' ? (
              <>
                <Text style={styles.modalTitle}>미등록 재고번호 안내</Text>
                <Text style={styles.modalMessage}>
                  등록되어 있는 재고번호가 없습니다. 새로 등록하시겠습니까?
                </Text>
                <View style={styles.modalBtnRow}>
                  <Pressable
                    accessibilityRole="button"
                    testID="modal-no"
                    style={[styles.modalBtn, styles.modalBtnSecondary]}
                    onPress={() => {
                      setUnregisteredStep('none');
                      setLookupResult(null);
                      setNewItemConfirmed(false);
                    }}
                  >
                    <Text style={styles.modalBtnSecondaryText}>아니오</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    testID="modal-yes"
                    style={[styles.modalBtn, styles.modalBtnPrimary]}
                    onPress={() => {
                      setUnregisteredStep('guide');
                    }}
                  >
                    <Text style={styles.modalBtnPrimaryText}>예</Text>
                  </Pressable>
                </View>
              </>
            ) : (
              <>
                <Text style={styles.modalTitle}>신규 등록 안내</Text>
                <Text style={styles.modalMessage}>재고번호 13자리와 품명을 정확히 입력해주세요</Text>
                <View style={styles.modalBtnRow}>
                  <Pressable
                    accessibilityRole="button"
                    testID="modal-guide-yes"
                    style={[styles.modalBtn, styles.modalBtnPrimary]}
                    onPress={() => {
                      setUnregisteredStep('none');
                      setNewItemConfirmed(true);
                      setScreen('edit');
                    }}
                  >
                    <Text style={styles.modalBtnPrimaryText}>예</Text>
                  </Pressable>
                </View>
              </>
            )}
          </View>
        </View>
      </Modal>

      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.flex}>
        <ScrollView contentContainerStyle={styles.page} keyboardShouldPersistTaps="handled">
          <View style={styles.header}>
            <View>
              <Text style={styles.eyebrow}>SAMHO PRECISION</Text>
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
            <Pressable
              style={[styles.tab, screen === 'search' && styles.tabActive]}
              onPress={() => setScreen('search')}
            >
              <Text style={[styles.tabText, screen === 'search' && styles.tabTextActive]}>재고 검색</Text>
            </Pressable>
            <Pressable
              style={[styles.tab, screen === 'edit' && styles.tabActive]}
              onPress={() => {
                setScreen('edit');
                void refresh();
              }}
            >
              <Text style={[styles.tabText, screen === 'edit' && styles.tabTextActive]}>재고 수정</Text>
            </Pressable>
            <Pressable
              style={[styles.tab, screen === 'settings' && styles.tabActive]}
              onPress={() => setScreen('settings')}
            >
              <Text style={[styles.tabText, screen === 'settings' && styles.tabTextActive]}>서버 연결</Text>
            </Pressable>
          </View>

          {screen === 'search' ? (
            <View style={styles.card}>
              <Text style={styles.cardTitle}>재고 검색</Text>
              <Text style={styles.subtitle}>
                재고번호 4자리 이상 입력 후 [검색]하거나 [QR 스캔]으로 현재 재고와 위치를 확인하세요.
              </Text>

              <View style={styles.numberHeading}>
                <Text style={styles.label}>재고번호 (4자리 이상)</Text>
                <View style={styles.actions}>
                  <Pressable
                    testID="run-search"
                    onPress={() => void runSearch(searchQuery)}
                    style={styles.qrButton}
                  >
                    <Text style={styles.qrText}>{searchBusy ? '검색 중…' : '검색'}</Text>
                  </Pressable>
                  <Pressable
                    testID="search-scan-qr"
                    onPress={() => void openScanner('search')}
                    style={styles.qrButton}
                  >
                    <Text style={styles.qrText}>▣ QR 스캔</Text>
                  </Pressable>
                </View>
              </View>

              <TextInput
                accessibilityLabel="검색 재고번호"
                testID="search-query"
                autoCapitalize="characters"
                autoCorrect={false}
                style={styles.input}
                placeholder="재고번호 4자리 이상 입력 (예: 0196 또는 3020-019670372)"
                placeholderTextColor="#8b9a9f"
                value={searchQuery}
                onChangeText={setSearchQuery}
                onSubmitEditing={() => void runSearch(searchQuery)}
                returnKeyType="search"
              />

              {searchResult && (
                <View style={styles.searchResultsWrap}>
                  <Text style={styles.searchSummary}>
                    검색 결과 총 {searchResult.count}건
                  </Text>
                  {searchResult.items.length === 0 ? (
                    <Text style={styles.empty}>일치하는 재고가 없습니다.</Text>
                  ) : (
                    searchResult.items.map((item, idx) =>
                      renderItemCard(item, `${item.number}-${idx}`, true),
                    )
                  )}
                </View>
              )}
            </View>
          ) : screen === 'edit' ? (
            <>
              <View style={styles.card}>
                <Text style={styles.cardTitle}>{isNewItemMode ? '신규 재고 등록' : '재고 수정'}</Text>
                <Text style={styles.subtitle}>
                  {isNewItemMode
                    ? '신규 등록 모드입니다. 재고번호 13자리와 품명, 수량, 완제품 위치를 정확히 입력하세요.'
                    : '재고번호 마지막 9자리를 반드시 모두 입력하세요. 기입한 항목만 최신화되고 비워둔 항목은 기존 엑셀 데이터가 유지됩니다.'}
                </Text>

                <View style={styles.numberHeading}>
                  <Text style={styles.label}>
                    재고번호
                    {isNewItemMode ? (
                      <Text style={styles.req}> *13자리 필수</Text>
                    ) : (
                      <Text style={styles.req}> *끝 9자리 필수 입력</Text>
                    )}
                  </Text>
                  <View style={styles.actions}>
                    <Pressable
                      testID="edit-lookup"
                      onPress={() => void lookupForEdit(form.number)}
                      style={styles.qrButton}
                    >
                      <Text style={styles.qrText}>{editSearching ? '확인 중…' : '조회'}</Text>
                    </Pressable>
                    <Pressable
                      testID="edit-scan-qr"
                      onPress={() => void openScanner('edit')}
                      style={styles.qrButton}
                    >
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
                  placeholder={
                    isNewItemMode
                      ? '재고번호 13자리 입력 (예: 7777-123456789)'
                      : '재고번호 끝 9자리 또는 13자리 입력'
                  }
                  placeholderTextColor="#8b9a9f"
                  value={form.number}
                  onChangeText={value => {
                    lookupSequence.current++;
                    setLookupResult(null);
                    setForm(old => ({ ...old, number: value }));
                  }}
                />

                {lookupResult?.status === 'found' &&
                  renderItemCard(lookupResult.item, 'edit-found-item', false)}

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

                {isNewItemMode && (
                  <View style={styles.newCard}>
                    <View style={styles.newHeaderRow}>
                      <Text style={styles.newTitle}>신규 재고 등록 모드</Text>
                      <Pressable onPress={() => setNewItemConfirmed(false)}>
                        <Text style={styles.newCancel}>취소</Text>
                      </Pressable>
                    </View>
                    <Text style={styles.newBody}>
                      재고번호 13자리와 정확한 품명, 수량, 완제품 위치를 모두 입력한 뒤 저장하세요.
                    </Text>
                  </View>
                )}

                {field('품명', 'name', isNewItemMode ? '정확한 품명 입력 (필수)' : '변경할 품명 (유지 시 비워두기)', {
                  required: isNewItemMode,
                })}

                {field(
                  '수량',
                  'quantity',
                  isNewItemMode ? '수량 숫자 입력 (필수, 예: 10)' : '변경할 수량 숫자 입력 (유지 시 비워두기)',
                  { required: isNewItemMode, numeric: true },
                )}
                <Text style={styles.helper}>+, - 부호 없이 수량을 숫자로 직접 입력하세요 (예: 50)</Text>

                {field(
                  '완제품 위치',
                  'location',
                  isNewItemMode ? '완제품 위치 입력 (필수)' : '변경할 완제품 위치 (유지 시 비워두기)',
                  { required: isNewItemMode },
                )}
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
                        : isNewItemMode
                          ? '신규 재고 등록 저장'
                          : '재고 수정 저장'}
                  </Text>
                </Pressable>
              </View>

              <View style={[styles.card, styles.historyCard]}>
                <View style={styles.historyHeader}>
                  <View>
                    <Text style={styles.historyTitle}>최근 처리 내역 ({records.length})</Text>
                    <Text style={styles.historySub}>PC 엑셀 반영 완료 상태를 확인합니다.</Text>
                  </View>
                  <Pressable
                    style={styles.qrButton}
                    onPress={() => void runSync(activeConnection.current, true)}
                  >
                    <Text style={styles.qrText}>동기화 확인</Text>
                  </Pressable>
                </View>
                {!records.length ? (
                  <Text style={styles.emptyCompact}>저장된 처리 내역이 없습니다.</Text>
                ) : (
                  records.slice(0, 10).map(record => {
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
                          <Text style={[styles.recordMsg, isErr && styles.recordMsgErr]}>
                            {record.message}
                          </Text>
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
            </>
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
  tabText: { color: '#627a80', fontWeight: '700', fontSize: 13.5 },
  tabTextActive: { color: '#123b42' },
  card: { padding: 20, borderRadius: 18, backgroundColor: '#fff', borderColor: '#e6eff0', borderWidth: 1 },
  historyCard: { marginTop: 16 },
  historyHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 },
  historyTitle: { fontSize: 16, fontWeight: '800', color: '#17363d' },
  historySub: { color: '#70858a', fontSize: 12, marginTop: 2 },
  cardTitle: { fontSize: 19, fontWeight: '800', color: '#17363d' },
  subtitle: { color: '#70858a', marginTop: 6, marginBottom: 20, fontSize: 13, lineHeight: 19 },
  numberHeading: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 7 },
  label: { color: '#29464d', fontSize: 14, fontWeight: '700', marginBottom: 7 },
  req: { color: '#c2410c', fontSize: 12, fontWeight: '800' },
  qrButton: { borderColor: '#b8d9d5', borderWidth: 1, borderRadius: 9, paddingHorizontal: 12, paddingVertical: 7, alignSelf: 'flex-start' },
  qrText: { color: '#087c78', fontWeight: '800', fontSize: 13 },
  actions: { flexDirection: 'row', gap: 8 },
  searchResultsWrap: { marginTop: 14 },
  searchSummary: { color: '#29464d', fontSize: 13, fontWeight: '800', marginBottom: 4 },
  itemCard: { backgroundColor: '#edf8f5', borderLeftColor: '#0b8580', borderLeftWidth: 4, padding: 14, borderRadius: 12, marginTop: 12 },
  itemHeaderRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 },
  itemBadge: { color: '#0b7a74', fontSize: 11.5, fontWeight: '800' },
  itemDate: { color: '#456b67', fontSize: 11.5, fontWeight: '700' },
  itemName: { color: '#154942', fontWeight: '800', fontSize: 16.5 },
  itemNumber: { color: '#39615c', fontSize: 12.5, marginTop: 2, fontWeight: '700' },
  statGrid: { flexDirection: 'row', gap: 8, marginTop: 10 },
  statBox: { flex: 1, backgroundColor: '#ffffff', borderRadius: 9, paddingVertical: 8, paddingHorizontal: 8, borderColor: '#cfe4df', borderWidth: 1 },
  statLabel: { color: '#5c7c78', fontSize: 10.5, fontWeight: '700' },
  statValQty: { color: '#087c78', fontSize: 16, fontWeight: '800', marginTop: 3 },
  statVal: { color: '#153a40', fontSize: 12.5, fontWeight: '800', marginTop: 4 },
  itemNote: { color: '#39615c', marginTop: 9, fontSize: 12.5, lineHeight: 18, fontWeight: '600' },
  cardEditBtn: { marginTop: 10, backgroundColor: '#ffffff', borderColor: '#9fd0ca', borderWidth: 1, borderRadius: 8, paddingVertical: 8, alignItems: 'center' },
  cardEditBtnText: { color: '#087c78', fontSize: 12.5, fontWeight: '800' },
  conflictCard: { backgroundColor: '#fef2f2', borderLeftColor: '#b91c1c', borderLeftWidth: 4, padding: 13, borderRadius: 10, marginTop: 12 },
  conflictTitle: { color: '#991b1b', fontWeight: '800', fontSize: 14, marginBottom: 4 },
  conflictBody: { color: '#b91c1c', fontWeight: '700', fontSize: 13.5, lineHeight: 20 },
  conflictSub: { color: '#7f1d1d', fontSize: 12, marginTop: 6, lineHeight: 18 },
  newCard: { backgroundColor: '#fffbeb', borderLeftColor: '#d97706', borderLeftWidth: 4, padding: 13, borderRadius: 10, marginTop: 12 },
  newHeaderRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 },
  newTitle: { color: '#92400e', fontWeight: '800', fontSize: 14 },
  newCancel: { color: '#b45309', fontWeight: '700', fontSize: 12.5, textDecorationLine: 'underline' },
  newBody: { color: '#78350f', fontSize: 12.5, lineHeight: 19 },
  field: { marginTop: 17 },
  input: { backgroundColor: '#f9fbfb', borderColor: '#d6e2e3', borderWidth: 1, borderRadius: 10, paddingHorizontal: 13, paddingVertical: 11, fontSize: 15, color: '#18363c', minHeight: 48 },
  multiline: { minHeight: 76, textAlignVertical: 'top' },
  helper: { color: '#788b8e', fontSize: 12, marginTop: 6 },
  primary: { backgroundColor: '#087c78', borderRadius: 11, padding: 15, marginTop: 22, alignItems: 'center' },
  primaryText: { color: '#fff', fontSize: 15, fontWeight: '800' },
  disabled: { opacity: 0.45 },
  empty: { textAlign: 'center', color: '#819397', padding: 28 },
  emptyCompact: { textAlign: 'center', color: '#819397', paddingVertical: 18, fontSize: 13 },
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
  scannerHeader: { paddingHorizontal: 20, paddingVertical: 16, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  scannerEyebrow: { color: '#5eead4', fontSize: 10.5, fontWeight: '800', letterSpacing: 1.8 },
  scannerTitle: { color: '#fff', fontWeight: '800', fontSize: 18, marginTop: 2 },
  closeBtn: { backgroundColor: 'rgba(255,255,255,0.14)', borderRadius: 9, paddingHorizontal: 14, paddingVertical: 8 },
  close: { color: '#fff', fontWeight: '800', fontSize: 13.5 },
  cameraWrap: { flex: 1, position: 'relative', overflow: 'hidden', backgroundColor: '#09181c' },
  camera: { flex: 1 },
  scanOverlay: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, justifyContent: 'center', alignItems: 'center' },
  scanFrame: { width: 248, height: 248, position: 'relative' },
  corner: { position: 'absolute', width: 34, height: 34, borderColor: '#2dd4bf' },
  cornerTL: { top: 0, left: 0, borderTopWidth: 4, borderLeftWidth: 4, borderTopLeftRadius: 10 },
  cornerTR: { top: 0, right: 0, borderTopWidth: 4, borderRightWidth: 4, borderTopRightRadius: 10 },
  cornerBL: { bottom: 0, left: 0, borderBottomWidth: 4, borderLeftWidth: 4, borderBottomLeftRadius: 10 },
  cornerBR: { bottom: 0, right: 0, borderBottomWidth: 4, borderRightWidth: 4, borderBottomRightRadius: 10 },
  scanGuideBadge: { marginTop: 20, backgroundColor: 'rgba(16, 42, 48, 0.82)', color: '#99f6e4', paddingHorizontal: 14, paddingVertical: 7, borderRadius: 20, fontSize: 12.5, fontWeight: '700', overflow: 'hidden' },
  scannerFooter: { paddingHorizontal: 22, paddingVertical: 20, alignItems: 'center' },
  scannerHelp: { color: '#fff', textAlign: 'center', fontSize: 14.5, fontWeight: '700' },
  scannerSubHelp: { color: '#99b8bc', textAlign: 'center', fontSize: 12, marginTop: 6 },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(12, 34, 40, 0.48)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  modalCard: {
    width: '100%',
    maxWidth: 360,
    backgroundColor: '#ffffff',
    borderRadius: 16,
    padding: 22,
    borderColor: '#dce8ea',
    borderWidth: 1,
  },
  modalTitle: { fontSize: 17, fontWeight: '800', color: '#12303a', marginBottom: 10 },
  modalMessage: { fontSize: 15, color: '#29464d', lineHeight: 22, marginBottom: 20 },
  modalBtnRow: { flexDirection: 'row', gap: 10 },
  modalBtn: { flex: 1, borderRadius: 10, paddingVertical: 13, alignItems: 'center' },
  modalBtnPrimary: { backgroundColor: '#087c78' },
  modalBtnPrimaryText: { color: '#ffffff', fontSize: 15, fontWeight: '800' },
  modalBtnSecondary: { backgroundColor: '#edf2f4', borderColor: '#d0dce0', borderWidth: 1 },
  modalBtnSecondaryText: { color: '#39555c', fontSize: 15, fontWeight: '800' },
});
