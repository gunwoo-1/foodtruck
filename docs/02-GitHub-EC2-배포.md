# 2단계. GitHub 업로드 + EC2 생성/배포

## 2-1. GitHub 저장소
1. github.com → 오른쪽 위 **+** → **New repository**
2. Repository name: `foodtruck`, **Public**, README/.gitignore/license **추가하지 않음** → Create
3. 저장소 주소(`https://github.com/아이디/foodtruck.git`)를 복사
4. 로컬에서 push (Claude가 실행, 처음이면 브라우저에서 GitHub 로그인 창이 뜸 → 직접 로그인)

> 왜 Public? EC2가 부팅할 때 별도 인증 없이 `git clone` 할 수 있게 하기 위해서입니다. 비밀번호나 키는 코드에 넣지 않았으므로 공개해도 안전합니다.

---

## 2-2. EC2 인스턴스 시작 (EC2 콘솔 → 인스턴스 → **인스턴스 시작**)

| 항목 | 값 |
|---|---|
| 이름 | `foodtruck-web` |
| AMI | **Amazon Linux 2023** (기본 선택, 프리 티어 사용 가능) |
| 인스턴스 유형 | **t3.micro** (또는 t2.micro, 프리 티어 표시된 것) |
| 키 페어 | **새 키 페어 생성** → 이름 `foodtruck-key`, RSA, .pem → 다운로드된 파일 보관 (없어도 EC2 Instance Connect로 접속 가능) |
| 네트워크 설정 → **편집** | VPC: 기본 VPC / 서브넷: 기본 설정 없음 / **퍼블릭 IP 자동 할당: 활성화** |
| 방화벽(보안 그룹) | **기존 보안 그룹 선택 → `foodtruck-web-sg`** |
| 스토리지 | 8 GiB gp3 (기본값) |
| **고급 세부 정보 → 사용자 데이터** | `deploy/user-data.sh` 내용 전체를 붙여넣고, 맨 위 5개 값(REPO_URL, DB_HOST, DB_PASSWORD, ADMIN_PIN, TRUCK_NAME)을 수정 |

→ **인스턴스 시작**

## 2-3. 확인 (부팅 + 설치에 약 3~5분)
1. 인스턴스 상태 `실행 중`, 상태 검사 `2/2 검사 통과` 확인
2. 인스턴스 선택 → **퍼블릭 IPv4 주소** 복사
3. 브라우저에서 확인
   - 손님 화면: `http://퍼블릭IP/`
   - 운영자 화면: `http://퍼블릭IP/admin` (PIN = user data에 넣은 ADMIN_PIN)
   - 시스템 구성도: `http://퍼블릭IP/architecture`
   - 헬스체크: `http://퍼블릭IP/health` → `{"ok":true,"db":"connected"}`
   - ⚠️ 주소창에 `https://`가 아니라 **`http://`** 로 입력

## 2-4. (선택) 탄력적 IP
EC2를 중지했다가 다시 시작하면 퍼블릭 IP가 바뀝니다. 고정하려면
EC2 → 네트워크 및 보안 → **탄력적 IP** → 탄력적 IP 주소 할당 → 작업 → **주소 연결** → `foodtruck-web` 선택

## 2-5. 문제가 생기면 (EC2 → 인스턴스 선택 → **연결** → EC2 Instance Connect → 연결)
```bash
sudo tail -n 50 /var/log/foodtruck-setup.log      # 설치 로그
sudo systemctl status foodtruck                    # 서비스 상태
sudo journalctl -u foodtruck -n 50 --no-pager      # 앱 로그 (DB 연결 오류 등)
```
- `DB 연결 실패 ... timeout` → RDS 보안 그룹(foodtruck-db-sg)의 소스가 foodtruck-web-sg인지, RDS에 db-sg가 붙어 있는지 확인
- `password authentication failed` → `/etc/foodtruck.env`의 DB_PASSWORD 수정 후 `sudo systemctl restart foodtruck`
- `database "foodtruck" does not exist` → RDS 생성 때 초기 DB 이름을 빠뜨린 경우

## 2-6. 코드 수정 후 재배포
```bash
cd /opt/foodtruck && sudo -u ec2-user git pull && sudo -u ec2-user npm install --omit=dev && sudo systemctl restart foodtruck
```

## 2-7. 데이터 유지 확인 (필수기능 6)
```bash
sudo systemctl restart foodtruck     # 앱 재시작
sudo reboot                          # 또는 서버 재부팅
```
→ 다시 접속해도 메뉴 품절 상태·주문 내역이 그대로 (RDS에 저장되어 있으므로)
