#!/usr/bin/env bash
set -euo pipefail

image="${1:?An image tag is required}"
cd /opt/discordttsbot
compose=compose.production.yml
incoming=compose.incoming.yml
saved=compose.previous.yml
stable=discord-voicebox-tts:stable

docker image inspect "$image" >/dev/null
docker compose --file "$incoming" config --quiet
if ! docker compose --file "$incoming" config --environment | grep -E '^TTS_COORDINATOR_PORT=[0-9]+$' >/dev/null; then
  curl --fail --silent --show-error --max-time 5 http://127.0.0.1:17493/health >/dev/null
fi

previous_image=""
if [ -f "$compose" ]; then
  cp "$compose" "$saved"
  previous_id="$(docker compose --file "$compose" ps --all --quiet bot)"
  if [ -n "$previous_id" ]; then
    previous_image="$(docker inspect --format '{{.Image}}' "$previous_id")"
  fi
fi

docker tag "$image" "$stable"
mv "$incoming" "$compose"
if docker compose --file "$compose" up -d --no-build --force-recreate bot; then
  for attempt in {1..45}; do
    if status="$(docker compose --file "$compose" logs --no-color --tail 100 bot)" &&
        grep -F 'Discord TTS is ready.' <<< "$status" >/dev/null; then
      printf 'Discord bot is online.\n'
      exit 0
    fi
    sleep 2
  done
fi

printf 'Discord readiness was not observed.\n' >&2
if [ -n "$previous_image" ]; then
  docker tag "$previous_image" "$stable"
  mv "$saved" "$compose"
  docker compose --file "$compose" up -d --no-build --force-recreate bot
else
  docker compose --file "$compose" stop bot
fi
exit 1
