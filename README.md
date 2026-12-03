# Voicebox 기반 Discord 맞춤형 TTS 봇

마이크를 쓰기 어려운 멤버가 통화방 채팅에 글을 쓰면, 같은 통화방에서 본인 또는 설정에서 선택한 목소리로 읽어 줍니다. 봇은 지정한 Discord 서버 한 곳에서 동작하고, 별도로 실행되는 Voicebox API를 통해 Qwen3-TTS 1.7B로 음성을 생성합니다.

## 준비

1. [Discord Developer Portal](https://discord.com/developers/applications)에서 앱과 봇을 만듭니다. **Bot** 설정에서 **Message Content Intent**를 켭니다.
2. 서버 설치에 `bot`, `applications.commands` 스코프를 사용합니다. 봇에 **View Channel**, **Connect**, **Speak**, **Read Message History**, **Add Reactions** 권한을 부여합니다. 음성 채널 권한은 채널별 설정을 따릅니다.
3. Discord 개발자 모드에서 서버 ID를 복사합니다. `.env.example`을 `.env`로 복사해 `DISCORD_TOKEN`, `DISCORD_GUILD_ID`를 설정합니다. `VOICEBOX_URL`은 봇에서 도달할 수 있는 Voicebox 서버 주소입니다. 토큰과 DB는 로컬 런타임에 보관합니다.
4. [Voicebox v0.7.1](https://github.com/jamiepine/voicebox/tree/v0.7.1) 백엔드를 실행합니다. 봇은 시작할 때 Qwen3-TTS 1.7B Base 모델을 미리 불러옵니다. 첫 실행에는 모델 다운로드가 필요할 수 있습니다. 음성 등록에는 한국어 녹음과 그 녹음의 실제 자막을 사용합니다. Voicebox가 이를 참조해 맞춤 음성을 생성합니다.

## 실행

로컬 개발에는 Node.js 24.17 이상과 PATH에 있는 FFmpeg가 필요합니다.

```sh
npm ci
npm test
npm start
```

같은 Linux 서버에서 Voicebox를 [공식 Docker Compose](https://github.com/jamiepine/voicebox/blob/v0.7.1/docker-compose.yml)로 실행하는 경우 Voicebox API는 기본적으로 호스트의 `127.0.0.1:17600`에 공개됩니다. 포트를 확인해 `.env`의 `VOICEBOX_URL`을 맞추고, 아래 명령으로 봇 컨테이너를 실행합니다. `--network host`는 Linux 호스트 기준입니다.

```sh
docker build -t discord-voicebox-tts .
docker run -d --name discord-voicebox-tts --restart unless-stopped \
  --network host --env-file .env -e DATA_DIR=/app/data \
  -v discord-tts-data:/app/data discord-voicebox-tts
```

봇의 SQLite 볼륨과 Voicebox의 프로필 데이터를 함께 보존하세요. 멤버 PC가 교대로 합성하도록 전환하려면 [공용 봇과 멤버 PC 연결](deploy/member-workers.md)을 따르세요.

## Discord에서 사용

| 명령 | 동작 |
| --- | --- |
| `/tts register sample transcript` | 자신의 샘플을 등록합니다. 이미 등록한 샘플이 있으면 3개까지 추가합니다. 샘플에서 실제로 읽은 문장을 입력합니다. |
| `/tts register sample transcript member` | 관리자가 해당 멤버의 동의를 받은 샘플을 등록하거나 추가합니다. |
| `/tts register sample transcript replace:True` | 기존 샘플을 새 녹음 하나로 교체합니다. |
| `/tts share enabled` | 내 음성을 다른 멤버에게 공유하거나 공유를 끕니다. 관리자는 어느 쪽이든 선택할 수 있습니다. |
| `/tts voice speaker` | 사용할 멤버의 음성을 선택합니다. 자신의 음성으로 돌아가려면 `speaker`를 비웁니다. |
| `/tts join` | 내가 있는 음성 채널로 봇을 초대합니다. 그 통화방에 딸린 채팅의 메시지를 읽습니다. |
| `/tts leave` | 현재 통화방에서 읽기를 종료합니다. |

봇과 작성자가 같은 음성 채널에 있을 때 최대 300자의 메시지를 접수 순서대로 읽습니다. 선택한 음성의 공유 권한을 잃으면 등록된 본인 음성으로 돌아갑니다. 음성 미등록, 대기열 초과, 길이 초과 또는 재생 오류에는 메시지에 ⚠️를 표시합니다.

메시지의 언어는 문장 단위로 감지하고, 한자만 있는 모호한 문장은 일본어로 읽습니다. 이모트, 일반 이모지, URL은 읽는 내용에서 뺍니다. 마침표로 분리된 짧은 같은 언어 문장은 합성 요청 하나로 묶어, 문장 사이에 다음 합성 요청을 기다리는 시간을 줄입니다. Voicebox v0.7.1은 요청한 구간의 합성을 마친 뒤 WAV를 전송하므로 첫 소리까지의 시간은 서버의 추론 속도에 따라 달라집니다.

Qwen3-TTS는 한국어, 영어, 일본어, 중국어, 독일어, 프랑스어, 러시아어, 포르투갈어, 스페인어, 이탈리아어를 지원합니다. 지원 범위 밖의 언어로 감지된 문장은 건너뛰고 메시지에 ⚠️를 표시합니다. [Qwen3-TTS 공식 문서](https://github.com/QwenLM/Qwen3-TTS)
