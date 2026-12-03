# Linux 서버에 상시 배포

GitHub Actions에서 코드를 검사하고 봇 이미지를 빌드합니다. 배포가 켜져 있으면 `main`에서 검사가 성공한 후 SSH로 이미지를 Linux 서버에 전송합니다. 서버에서는 Docker가 Discord 봇을, systemd가 Voicebox 백엔드를 관리합니다.

아래 절차는 서버 한 대에서 봇과 Voicebox를 함께 운영하는 방식입니다. 멤버 PC 교대 운영에는 [공용 봇과 멤버 PC 연결](member-workers.md)을 사용하세요.

## 서버 준비

- x86-64 Linux 서버, Docker Engine과 Compose 플러그인, Python 3.12, Git, Just, FFmpeg, libsndfile, curl, SSH가 필요합니다. 음성 연결에는 Discord로 나가는 HTTPS·WebSocket과 UDP 통신이 필요합니다.
- CPU 서버에서도 Qwen을 시험할 수 있습니다. 실제 통화에서 감당할 수 있는 지연인지 확인하세요. GPU 서버라면 NVIDIA 드라이버를 설치하고 `nvidia-smi`로 장치를 확인합니다. [Voicebox GPU 안내](https://docs.voicebox.sh/overview/gpu-acceleration)
- 기존 봇의 등록 음성을 가져오려면 봇의 `voices.sqlite`와 Voicebox의 프로필 DB·샘플 디렉터리를 함께 옮기세요. 각 서비스가 중지된 상태에서 복사하고, 봇의 DB와 Voicebox 프로필 ID가 같은 백업에서 왔는지 확인하세요.

## Voicebox 실행

서버에 Voicebox 소스를 `/opt/voicebox`에 체크아웃하고, 최신 요구 사항은 사용하려는 태그의 설치 지침을 따릅니다. 아래 예시는 `v0.7.1`을 사용합니다. `just setup-python`은 체크아웃 및 가상환경 경로에 쓸 수 있는 사용자로 실행하세요. [Voicebox 개발 환경](https://docs.voicebox.sh/developer/setup)

```sh
sudo git clone --branch v0.7.1 --depth 1 https://github.com/jamiepine/voicebox.git /opt/voicebox
sudo chown -R "$(id -u):$(id -g)" /opt/voicebox
cd /opt/voicebox
just setup-python
```

`voicebox` 시스템 계정을 만들고, 이 저장소의 `deploy/discordttsbot-voicebox.service`를 서버의 `/etc/systemd/system/`에 설치합니다. 아래에서 현재 디렉터리는 봇 저장소 복사본입니다.

```sh
id voicebox >/dev/null 2>&1 || sudo useradd --system --no-create-home --shell /usr/sbin/nologin voicebox
sudo install -m 644 deploy/discordttsbot-voicebox.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now discordttsbot-voicebox
curl --fail http://127.0.0.1:17493/health
curl --fail --max-time 600 -H 'Content-Type: application/json' \
  -d '{"model_name":"qwen-tts-1.7B"}' http://127.0.0.1:17493/models/load
```

Voicebox는 서버의 루프백 주소에만 바인딩합니다. 백엔드 데이터와 모델 캐시는 `/var/lib/discordttsbot-voicebox`에 저장합니다.

## 봇 배포

1. 배포 전용 SSH 계정에서 Docker를 사용할 수 있게 하고, `/opt/discordttsbot`에 쓸 수 있게 합니다. 그 계정에 이 배포용 SSH 공개 키를 등록합니다.
2. 서버의 `/opt/discordttsbot/.env`에 `DISCORD_TOKEN`과 `DISCORD_GUILD_ID`를 설정합니다. 기본 Voicebox 주소는 `http://127.0.0.1:17493`입니다. `.env` 권한은 `600`으로 설정하세요.
3. GitHub 저장소의 **Settings → Secrets and variables → Actions**에서 저장소 변수 `DEPLOY_HOST`, `DEPLOY_USER`를 추가합니다. SSH 포트가 22가 아니면 `DEPLOY_PORT`도 추가합니다. 저장소 비밀로 `DEPLOY_SSH_KEY`와, 서버 관리자 화면에서 지문을 확인한 `DEPLOY_KNOWN_HOSTS` 항목을 넣습니다. 비표준 포트면 known_hosts 항목의 호스트 형식은 `[호스트]:포트`입니다.
4. 로컬에서 같은 Discord 토큰으로 실행 중인 봇을 멈춥니다. 저장소 변수 `DEPLOY_ENABLED`를 `true`로 바꾼 뒤, GitHub Actions의 **Test and build**에서 `main` 브랜치로 수동 실행합니다. 이후 `main`에 반영되는 변경은 검사가 성공하면 자동 배포됩니다.
5. 서버에서 `docker compose -f /opt/discordttsbot/compose.production.yml logs bot`을 실행해 `Discord TTS is ready.`를 확인합니다. 그 다음 Discord에서 `/tts join`과 실제 통화방 채팅 재생을 시험합니다.

서버는 Discord 접속을 확인할 수 없으면 직전 배포 이미지를 다시 띄웁니다. 서버 재부팅 시에는 systemd와 Docker가 두 서비스를 시작합니다.
