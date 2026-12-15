#!/bin/bash
# EC2 (Amazon Linux 2023) 최초 부팅 시 자동 실행되는 설치 스크립트
# ▼▼▼ 아래 5개 값만 본인 것으로 바꿔서 EC2 "사용자 데이터"에 붙여넣기 ▼▼▼
REPO_URL="https://github.com/gunwoo-1/foodtruck.git"
DB_HOST="foodtruck-db.xxxxxxxx.ap-northeast-2.rds.amazonaws.com"
DB_PASSWORD="RDS마스터암호"
ADMIN_PIN="1234"
TRUCK_NAME="행복 푸드트럭"
# ▲▲▲ 여기까지 ▲▲▲

set -euxo pipefail
exec > >(tee /var/log/foodtruck-setup.log) 2>&1

# 1) Node.js, git 설치
dnf install -y nodejs git
command -v npm || dnf install -y nodejs-npm

# 2) 소스 코드 받기 + 의존성 설치
APP_DIR=/opt/foodtruck
rm -rf "$APP_DIR"
git clone --depth 1 "$REPO_URL" "$APP_DIR"
cd "$APP_DIR"
npm install --omit=dev --no-audit --no-fund

# 3) RDS SSL 인증서 번들 다운로드 (DB 연결 암호화 + 서버 인증서 검증)
curl -fsSL -o "$APP_DIR/rds-ca.pem" https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem || true
chown -R ec2-user:ec2-user "$APP_DIR"

# 4) 환경 변수 (비밀번호는 코드/GitHub가 아닌 서버에만 저장)
cat > /etc/foodtruck.env <<EOF
PORT=80
DB_HOST=$DB_HOST
DB_PORT=5432
DB_USER=postgres
DB_PASSWORD=$DB_PASSWORD
DB_NAME=foodtruck
DB_SSL_CA=$APP_DIR/rds-ca.pem
ADMIN_PIN=$ADMIN_PIN
TRUCK_NAME=$TRUCK_NAME
TZ=Asia/Seoul
EOF
chmod 600 /etc/foodtruck.env

# 5) systemd 서비스 등록 (부팅 시 자동 시작, 죽으면 5초 후 자동 재시작)
cat > /etc/systemd/system/foodtruck.service <<EOF
[Unit]
Description=Foodtruck order service
After=network-online.target
Wants=network-online.target

[Service]
User=ec2-user
WorkingDirectory=$APP_DIR
EnvironmentFile=/etc/foodtruck.env
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=5
AmbientCapabilities=CAP_NET_BIND_SERVICE

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now foodtruck
echo "설치 완료"
