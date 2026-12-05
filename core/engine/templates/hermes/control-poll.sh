#!/bin/sh
# ai-hub-managed: control-poll.sh v=3
# ai-hub control poll. Lo instala `ai-hub control enroll` en <HERMES_HOME del perfil>/scripts/ y lo ejecuta un
# cron de Hermes sin agente:
#   hermes -p <perfil> cron create "every 15m" --name <job> --no-agent --script <este script> --deliver discord
# Su stdout es UN mensaje de Discord (aviso de caída, de recuperación o una decisión), o nada.
# `control poll` separa lectura, decisión y escritura, y guarda su salud en .ai-hub/runs/health.json.
# Sin credenciales: el token lo lee `ai-hub` de .ai-hub/.env dentro de su propio proceso.
# Este archivo lo gestiona AI-Hub: `enroll --yes` lo sustituye (con copia) cuando hay una versión nueva.
# Si quieres mantener tu propia versión, quita la línea `ai-hub-managed` y enroll no la tocará.
set -eu
REPO='__AI_HUB_REPO__'
MARK='__AI_HUB_MARK__'
# Guarda (named-hermes-profiles): sin el proyecto o sin AI-Hub en él, un aviso y después silencio. La marca vive
# junto al script porque el repositorio puede no existir; desaparece sola cuando el proyecto vuelve.
if [ ! -d "$REPO" ] || { [ ! -e "$REPO/node_modules/.bin/ai-hub" ] && ! command -v ai-hub >/dev/null 2>&1; }; then
  if [ ! -e "$MARK" ]; then
    : > "$MARK" 2>/dev/null || true
    echo "[ai-hub] El poll de __AI_HUB_JOB__ no encuentra su proyecto con AI-Hub en $REPO; no volverá a avisar."
    echo "Si el proyecto ya no existe, retira el job: hermes -p __AI_HUB_PROFILE__ cron pause __AI_HUB_JOB__ y después hermes -p __AI_HUB_PROFILE__ cron remove __AI_HUB_JOB__ (borrado sin verificar en Hermes)."
  fi
  exit 0
fi
rm -f "$MARK" 2>/dev/null || true
cd "$REPO"
# Espejo de solo lectura: se actualiza si es un clon git; un fallo no bloquea el poll.
git fetch --quiet --prune origin 2>/dev/null || true
exec npx --no-install ai-hub control poll
