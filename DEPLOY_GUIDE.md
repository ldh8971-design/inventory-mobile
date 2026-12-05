# 재고 자동화 시스템 — 테스트 · 운영 전환 · 실기기 배포 가이드

구글 폼과 구글 시트를 완전히 제거하고, **휴대폰(LTE/5G) ⇄ HTTPS 클라우드 중계 ⇄ 회사 PC(유선 LAN) ⇄ 로컬 엑셀 대장**으로 동작하도록 구성되었습니다.

---

## 1. 핵심 동작 규칙 (검증 완료)
1. **재고 검색 & QR 스캔**: 앱에서 Full 재고번호, 끝 9자리, 또는 13자리 라벨 QR 스캔으로 품목 검색 후 수정.
2. **초도품(미등록 품목) 신규 등록**: 엑셀에 없는 재고번호는 **Full 재고번호 + 정확한 품명 + 완제품 위치 + 초기 수량(부호 없는 숫자)** 4가지를 모두 입력해야만 등록됨.
3. **재고번호 충돌 차단**: Full 재고번호는 다른데 마지막 9자리만 같은 품목이 이미 엑셀에 있으면 **엑셀을 수정하지 않고** 앱·PC 프로그램·`재고정리내역.xlsx` 모두에 아래 경고를 표시:
   > `동일한 제품으로 추정되는 제품이 있으나, 재고번호가 다름. 확인요망`
4. **별도 이력 엑셀 자동 저장**: PC 프로그램이 모든 수정·초도품 등록·실패/충돌 내역을 `재고정리내역.xlsx`(`최신화 내역` / `최신화 실패` 시트)에 자동 저장.

---

## 2. 1단계: 테스트용 복사본 엑셀로 PC 프로그램 실행 및 검증
1. `inventory-mobile/desktop/PC관리프로그램_실행.bat` 실행 (또는 `python desktop/pc_app.py`)
2. 기본 대상 엑셀이 테스트 복사본(`demo/시연용_가상재고대장.xlsx`)으로 설정되어 있으므로 안전하게 시험 가능
3. **[수신 시작]** 클릭 → 앱에서 검색·수정·초도품 등록·충돌 테스트 후 **[재고정리내역 열기]**로 이력 엑셀 확인

---

## 3. 2단계: 회사 PC(LAN) ↔ 휴대폰(LTE/5G) HTTPS 중계 서버 배포 (무료 Cloudflare)
사내 방화벽 포트를 열지 않고도 모바일 데이터에서 회사 PC 엑셀을 안전하게 갱신할 수 있습니다.

```powershell
cd "C:\Users\samsung\orca\projects\재고 자동화 프로젝트\inventory-mobile\relay"
npm install
npx wrangler login
npx wrangler d1 create inventory-relay-db
```
1. 출력된 `database_id`를 `relay/wrangler.toml`의 `REPLACE_WITH_YOUR_D1_DATABASE_ID` 자리에 붙여넣기
2. DB 테이블 생성 및 보안 토큰 2개(앱용·PC용) 등록 후 배포:
```powershell
npm run db:init
npx wrangler secret put APP_TOKEN   # 휴대폰 앱에 입력할 8자리 이상 코드
npx wrangler secret put PC_TOKEN    # PC 프로그램에 입력할 인증 키
npm run deploy
```
3. 배포 후 출력된 `https://inventory-https-relay.<본인계정>.workers.dev` 주소를:
   - **PC 프로그램 → [연결 · 엑셀 설정]** → `원격 HTTPS 중계` 선택 → 주소 & `PC_TOKEN` 저장 → **[수신 시작]**
   - **휴대폰 앱 → [서버 연결]** → 주소 & `APP_TOKEN` 입력 → **[연결 확인 및 저장]**

---

## 4. 3단계: GitHub을 이용한 앱 배포 (iPhone · Android 실기기)

### A. GitHub Pages 웹앱 (PWA — iPhone & Android 즉시 설치)
- 접속 주소: **`https://ldh8971-design.github.io/inventory-mobile/`**
- **iPhone 설치**: Safari로 위 주소 열기 → 하단 **공유(□↑)** → **홈 화면에 추가**
- **Android 설치**: Chrome으로 위 주소 열기 → 우측 상단 메뉴(⋮) → **홈 화면에 추가 / 앱 설치**
- HTTPS 환경에서 동작하므로 모바일 데이터(LTE/5G) + 카메라 QR 스캔이 바로 작동합니다.

### B. GitHub Actions Android APK 자동 빌드 & 배포 (Releases)
- GitHub 저장소의 **Actions → `Build Android APK (GitHub Releases)` → `Run workflow`** 를 누르거나 `v1.0.0` 태그를 푸시하면 자동으로 Android `.apk` 파일이 빌드되어 **Releases** 페이지에 업로드됩니다.
- Android 휴대폰에서 Releases 페이지의 `inventory-mobile-android.apk`를 받아 바로 설치할 수 있습니다.

### C. (선택) Expo EAS 빌드 사용 시
```powershell
cd "C:\Users\samsung\orca\projects\재고 자동화 프로젝트\inventory-mobile"
npm install -g eas-cli
eas login
eas build --platform android --profile preview
```

---

## 5. 4단계: 실제 재고관리대장 연결
테스트용 복사본 엑셀에서 모든 시나리오(기존 수정, 초도품 신규 등록, 9자리 충돌 경고, `재고정리내역.xlsx` 출력)를 확인한 뒤:
1. PC 프로그램 → **[연결 · 엑셀 설정]**
2. `대상 재고관리대장 엑셀`을 실제 파일(`완제품 재고 관리대장(2026).xlsx`)로 변경
3. `최신화 내역 저장 엑셀` 경로 지정 후 **[설정 저장]** → **[수신 시작]**
