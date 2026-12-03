# 공용 봇과 멤버 PC 연결

가벼운 Linux 서버 한 대에서 Discord 봇과 합성 작업 배정을 같이 실행합니다. 서버에는 Discord 설정과 음성 프로필만 보관하면 됩니다. 실제 음성은 먼저 연결한 멤버 PC의 Voicebox와 Qwen3-TTS 1.7B가 생성합니다.

## 기존 음성 데이터 가져오기

현재 Windows 프로젝트 폴더에서 독립 Voicebox API를 켠 채 실행합니다. 끝날 때 원본 봇의 DB와 Voicebox 프로필은 그대로 남습니다. 옮기는 동안 등록이나 음성 설정을 바꾸면 복사본에 반영되지 않으므로, 최종 전환 직전에는 로컬 Discord 봇을 멈추고 복사합니다.

```powershell
npm.cmd run import-voices -- data/voices.sqlite data/coordinator-transfer.sqlite
```

전송할 SQLite 파일에는 멤버 녹음·대본·설정이 포함됩니다. 서버로 직접 전송한 뒤 Docker 볼륨 `discordttsbot_bot-data`의 `voices.sqlite`로 넣습니다. 예시는 새 볼륨과 첫 배포를 기준으로 하며 기존 파일이 있으면 중단합니다.

```sh
docker volume create discordttsbot_bot-data
docker run --rm -v discordttsbot_bot-data:/store \
  -v "$PWD/coordinator-transfer.sqlite:/incoming.sqlite:ro" alpine \
  sh -ec 'test ! -e /store/voices.sqlite; cp /incoming.sqlite /store/voices.sqlite; chown 1000:1000 /store/voices.sqlite'
```

## 공용 봇 실행

1. [Linux 서버 배포 안내](README.md)의 봇 배포 절차에 따라 서버에 Discord 토큰과 서버 ID를 넣습니다. 서버의 `.env`에 `TTS_COORDINATOR_PORT=17800`도 설정합니다. Voicebox systemd 서비스는 이 서버에 설치할 필요가 없습니다.
2. 같은 서버에서 Caddy 같은 HTTPS 역방향 프록시를 사용해 DNS에 연결한 호스트를 로컬 조정 포트로 전달합니다. 조정 서비스는 `127.0.0.1`에서만 수신하며, 배포는 프로세스 한 개를 유지합니다.

```caddy
tts.example.com {
    reverse_proxy 127.0.0.1:17800
}
```

3. 서버의 봇이 `Synthesis coordinator is ready.`와 `Discord TTS is ready.`를 기록하는지 확인한 뒤, 멤버 PC에서 워커를 시작합니다. 공개 주소의 `/health`에서는 세션이 배정됐는지와 모델이 준비됐는지 확인할 수 있습니다.

## 멤버 PC 실행

1. Discord에서 `/tts worker`를 실행해 본인에게만 보이는 키를 발급합니다. 워커용 파일에서 `.env.worker.example`을 `.env.worker`로 복사하고 서버의 HTTPS 주소와 키를 입력합니다. 키를 재발급하면 기존 키는 만료됩니다.
2. Node.js 24.17 이상과 Voicebox를 설치하고 CUDA 백엔드, Qwen3-TTS 1.7B Base 모델을 준비합니다. Windows 워커는 기본적으로 로컬의 `17602` 포트에 Voicebox를 띄웁니다.
3. `start-worker.cmd`를 더블클릭합니다. 다른 PC가 합성을 맡고 있으면 로컬 Voicebox를 시작하기 전에 종료합니다. 현재 담당 PC는 `Ready to synthesize.`가 나온 뒤 합성을 처리합니다. 평소처럼 Discord에서 `/tts join`을 사용합니다.
4. 교대하려면 담당 PC에서 Ctrl+C로 워커를 종료한 뒤 다른 PC에서 실행합니다. PC가 갑자기 꺼지면 통신이 끊긴 상태가 최대 약 18초 지속된 뒤 다른 PC가 맡을 수 있습니다. 새 담당 PC는 합성이 필요한 프로필의 녹음과 대본을 공용 서버에서 가져옵니다.

공용 서버는 Discord 토큰과 음성 데이터를 보관합니다. 멤버 PC에는 본인의 합성 연결 키만 설정합니다.
