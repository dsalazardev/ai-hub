# @dsalazardev/ai-hub-cli

Arnés agéntico instalable para repositorios de software. Instala un motor común
—CLI, reglas, agentes, skills, guardias— y lo proyecta hacia las herramientas que
el proyecto ya usa, sin acoplarse a un lenguaje ni a un dominio concreto.

## Requisitos

- Node.js >= 22
- [uv](https://docs.astral.sh/uv/getting-started/installation/) con `uvx` en el PATH: `init` e `install`
  ejecutan Spec Kit con `uvx --from specify-cli==<versión fijada>`, sin `uv tool install`.
- `bash` para los scripts `sh` de Spec Kit (por defecto en todas las plataformas). En Windows,
  Git for Windows (Git Bash) en el PATH; el lanzador `bash` de WSL sin distribución no sirve.
  Alternativa: `speckit.script: ps` en `manifest.yaml` (requiere PowerShell).
- Opcional, para el plano de control (0.19.0): Hermes ≥ 0.23 en el host y dos bots de Discord, uno por perfil
  (control y advisor, con el nombre que elijas). Sin el segundo token el advisor queda pendiente y se retoma con
  `ai-hub advisor enroll`; sin Hermes el arnés funciona igual.

## Uso rápido

En un repositorio vacío o existente:

```bash
npx @dsalazardev/ai-hub-cli init --yes
npx @dsalazardev/ai-hub-cli install
npx @dsalazardev/ai-hub-cli doctor
```

`init` detecta el preset según el stack del repositorio y materializa `.ai-hub/`,
que es obligatoria, e instala Spec Kit en la raíz con las extensiones `bug` y `assess`.
`install` proyecta reglas, agentes y skills a los destinos declarados en `targets` y
repite la instalación de Spec Kit. `doctor` valida motor, preset, manifiesto, deriva y
Spec Kit.

## Spec Kit

Spec Kit ejecuta los 17 comandos de la metodología; AI-Hub define roles, estados y
etiquetas. El paquete declara el rango soportado de `specify-cli` (`supported`, única
fuente: toda resolución usa el rango y toma la última estable dentro de él, sin pin exacto
ni fecha de resolución) y fija la versión de las extensiones. `manifest.yaml` puede
restringir la versión dentro del rango (`speckit.version`, que se instala exacta), elegir
el script (`speckit.script: sh | ps`) y la integración por defecto
(`speckit.defaultTarget`), pero no ampliar el rango ni cambiar las extensiones.

- Una instalación deja `.specify/scripts/{bash,powershell,python}` con seis archivos cada
  uno: la secuencia interna corre un `specify init` por tipo de script y deja el elegido
  al final. Los directorios de los tipos no elegidos existen pero nadie los invoca: es el
  comportamiento esperado, no un fallo.
- Spec Kit se instala en `claude`, `opencode`, `pi` y `cursor` (`cursor-agent`). **Copilot
  no recibe Spec Kit**: recibe agentes, reglas y la regla `ai-hub-speckit`.
- Sin `uv`, sin red y sin caché para el rango soportado, o sin `bash` con `script: sh`,
  `init` sale con código 2 **antes de escribir nada** y dice qué falta.
- `init --no-speckit` instala sin Spec Kit y deja el arnés **degradado** (`doctor` sale 1).
  Un `ai-hub install` posterior sin la bandera lo reactiva.
- `.specify/` y `specs/` se versionan; las copias de los comandos en las carpetas de los
  asistentes no, y `install` las regenera en un clon nuevo.

### CI

`doctor` no necesita Python, pero un clon nuevo no tiene las copias de los comandos de
Spec Kit en las carpetas de los asistentes, que están ignoradas. El job instala `uv`,
regenera con `install` y verifica:

```yaml
- uses: astral-sh/setup-uv@v6
- run: npx @dsalazardev/ai-hub-cli install
- run: npx @dsalazardev/ai-hub-cli doctor
```

Si la detección es ambigua, el preset se elige explícitamente:

```bash
npx @dsalazardev/ai-hub-cli init --preset angular-express --yes
```

Destinos admitidos: `claude`, `opencode`, `pi`, `cursor`, `copilot`. Se pueden
limitar:

```bash
npx @dsalazardev/ai-hub-cli install --targets claude
```

## Comandos

| Comando | Qué hace |
|---|---|
| `init` | Detecta el repo, elige preset e imprime el plan; `--yes` lo aplica, `--preset <id>`, `--preset-only`, `--targets`, `--no-speckit`, `--dir <ruta>` (destino explícito; si `AI_HUB_DIR` también está definido, deben coincidir o sale 2). Nunca escribe en un ancestro con `manifest.yaml` por su cuenta: en interactivo pregunta, y con `--yes` sale 2 pidiendo `--dir`. El destino debe existir y admitir escritura. La ruta absoluta va a stderr (`ai-hub: destino <ruta>`) y el resumen termina con `init: instalado en <ruta>` |
| `install` | Materializa el preset y sincroniza destinos; refresca copias de `.ai-hub/` no tocadas |
| `add` | Añade una skill o agente del catálogo al proyecto |
| `list` | Preset, destinos, comandos, skills y agentes; `--collisions` |
| `sync` | Reproyecta; `--check` no escribe, `--check-lock` verifica integridad |
| `drift` | Informa diferencias entre fuentes y destinos |
| `doctor` / `check` | Diagnóstico completo del arnés; `--online` comprueba la identidad del tracker (redactada) |
| `backups` / `restore` | Lista y restaura snapshots (sin `.ai-hub/.env` ni `.ai-hub/runs/`) |
| `uninstall` / `purge` | Retira un activo añadido / los destinos generados, con snapshot previo |
| `upgrade` / `repair` | Actualiza y re-sincroniza / reaplica solo lo que falta o está roto |
| `worktrees` / `trunk` | Reaper conservador de worktrees / estado de la rama principal |
| `memory` / `context` | Ledger y `.planning/context-next.md` (solo taller) |
| `env` | `env exec -- <cmd>`: ejecuta con `.ai-hub/.env` cargado, sin bash ni PowerShell |
| `tracker` | `tracker set-project <ruta> [--verify]`: fija `manifest.tracker.project` y re-sella; nunca toca `.ai-hub/.env` |
| `ci` | `ci gitlab` / `ci devcontainer` (Node + uv + bash): plantillas solo a petición, `--force` |
| `hooks` | `hooks install --pre-commit|--post-merge`: hooks de git que fallan abiertos |
| `gate` | Artefactos por feature, WIP, `--seal <hash>` fail-closed y comandos del manifiesto; `--quick` |
| `runs` | Telemetría cerrada en `.ai-hub/runs/`: `start`, `event` (`--from-status`), `note`, `end`, `list` |
| `locks` | Muestra (`show`) o libera explícitamente (`release --yes`) un lock X1; un dueño vivo de este host nunca se libera, y uno de otro host o ilegible solo así |
| `orchestrate` | `discover` informa presencia, versión y operabilidad de Claude Code, Codex y OpenCode sin leer credenciales; `run --grant <id> --task-file <archivo>` ejecuta una concesión aprobada con el primer harness elegible de `manifest.runner.order` (lock del worktree, contexto canónico, fallback solo antes del arranque, cierre vinculado al run). Elegibles hoy: Claude Code 2.1.330 y Codex 0.172.0 (medidos); OpenCode no verificable |
| `delivery` | `open <iid>`: único camino de push. Empuja sin forzar la rama de la asociación de la issue (`push_rejected` si el remoto avanzó) y abre la petición de cambio en draft; la última línea es JSON `{ok, reason, changeRequest}`. La invoca el despachador como proceso aparte tras un cierre aceptado, o el propietario; nunca aprueba ni fusiona |
| `captures` | Lista (`list <archivo>`) o libera (`release <captura> --yes`) las capturas de escrituras externas detectadas; con tres sin liberar el motor no reemplaza ese archivo (`capture_quota_full`) |
| `control` | `control tick --dry-run [--json] [--issue] [--labels-from] [--online]`: propone, no aplica |
| `review` | `review consolidate <informes…>`: consolida el panel de refutación por stdout |
| `seal` | `seal review --verdict <APPROVE|APPROVE_WITH_NITS|CHANGES_REQUESTED> [--base <ref>]`: liga el veredicto al diff real; la guardia `ship` lo exige |
| `adopt` | Adopta un arnés heredado por fases: `--dry-run` primero, `--yes` con snapshot |
| `hook` | Hook de host `pre|post|stop` (stdin); siempre sale 0 |

**Integraciones opcionales y código de salida.** Con la instalación base verificada, el tracker y el plano de control
corren aislados: su fallo no cambia el código de salida de `init`, que sale con 0. Si algo queda a medias, `init`
escribe un aviso en stderr (la etapa, lo que está listo, lo que falta y cómo seguir) y termina stdout con una línea
por integración ofrecida o pedida:

```text
ai-hub-integration: name=<tracker|control|advisor> state=<no-solicitada|completada|pendiente|fallida|no-verificable> stage=<etapa|-> action=<comando|->
```

Un script la lee con `^ai-hub-integration: name=(\S+) state=(\S+) stage=(\S+) action=(.*)$`; `action` ocupa el resto
de la línea. Migración desde 0.14.0: un fallo de Hermes ya no sale con 1. Trata `fallida` y `pendiente` como «no
conectado». Los argumentos inválidos de `--connect-hermes` salen con 2 antes de escribir nada, y un fallo de la base
sigue saliendo con un código distinto de 0, sin líneas de estado.

La acción depende de lo que quedó guardado:

- **Sin guardar.** Si el token del perfil o `manifest.control` faltan, la acción es retomar la conexión con
  `ai-hub init --yes --connect-hermes --advisor-pending --discord-channel <id> --approver <id> --discord-token-stdin` (o `ai-hub init`
  en una terminal), aportando de nuevo el token, el canal y el aprobador.
- **Guardada.** `ai-hub control enroll --yes`.

`ai-hub help` lista los 33 comandos. `verify` es alias de `gate`.

### Idea del proyecto

La idea alimenta `backlog/seed.md` y nunca entra al plan, al lock, al manifiesto ni a `.ai-hub/runs/`. Hay cuatro
fuentes, con un solo contrato:

| Fuente | Cómo | Cuándo usarla |
|---|---|---|
| Pegado en el asistente | `npx ai-hub init` (sin flags), paso de la idea | Textos cortos o pegados en Windows Terminal, iTerm, GNOME… |
| Tu editor | **Ctrl+E** dentro de la entrada, o `init --yes --idea-editor` | Textos largos; usa `$VISUAL`, luego `$EDITOR`, luego `code --wait` o Notepad/`vi` |
| Archivo | `init --yes --idea-file idea.md` | La vía canónica no interactiva |
| Entrada estándar | `cat idea.md \| npx ai-hub init --yes --idea-stdin` | Tuberías y CI |

En la entrada del asistente **Enter no envía**: termina con **Ctrl+D** o con una línea que contenga solo `.`.
Con la entrada vacía, cualquiera de los dos salta el paso; **Esc** o **Ctrl+C** cancelan el init entero sin
escribir nada. La entrada activa *bracketed paste*, consume todo el pegado antes de devolver y no reimprime el
texto: muestra un contador y las últimas tres líneas.

Si se dan varias fuentes se usa una sola, en el orden `--idea-file` > `--idea-stdin` > `--idea-editor`, y una
línea dice cuál se ignoró. `--idea-stdin` no se combina con `--discord-token-stdin` (el token es lo único que viaja
por esa entrada). Todas normalizan igual: fuera el BOM, CRLF/CR → LF, fuera los saltos finales; el byte NUL o el
UTF-8 inválido salen con 2. El límite es 4 MiB, ajustable en bytes con `AI_HUB_MAX_IDEA`; nunca se trunca.

`backlog/seed.md` guarda la idea en un fence más largo que cualquier racha de backticks que contenga, con la fecha
y la fuente. Si ya existe con otra idea, no se sobrescribe y se informa la colisión; uno de 0.13.0 (idea sin fence)
migra solo si su texto coincide. `backlog/pre-prompt.md` es plantilla del motor: se refresca si no la editaste.

> **Windows:** la consola entrega un pegado a unos 15 KB/s (medido sobre ConPTY, con el render activado o no), así
> que para textos de más de ~64 KiB usa **Ctrl+E** o `--idea-file`. El límite de 4 MiB es de memoria, no de pegado.
> En conhost (la consola clásica de Windows 10) además no hay *bracketed paste*: también ahí, Ctrl+E o `--idea-file`.
> Detalle del fallo que esto corrige en [SECURITY.md](SECURITY.md#known-vulnerabilities).

### Credenciales (opt-in)

`init` ignora `.ai-hub/.env` y escribe solo `.ai-hub/.env.example` con `CHANGEME`. El `.env` real lo
crea la persona: a mano o en el último paso del asistente interactivo (saltable con Enter, enmascarado,
nunca con `--yes`). Ese paso escribe solo `GITLAB_URL` y `GITLAB_TOKEN`; la ruta del proyecto que pregunta después
va a `manifest.tracker.project`. Ningún agente pide tokens; los comandos que los necesitan van por
`ai-hub env exec -- <cmd>`, que exporta además el proyecto resuelto, codificado.

## Checks de Spec Kit en `doctor`

`doctor` verifica la instalación de Spec Kit leyendo `.specify/` y calculando hashes; no
ejecuta Python ni `uvx`. En el checkout del motor todos informan `no aplica`.

| Check | Criterio | Reparación |
|---|---|---|
| `speckit:managed` | `speckit.managed` no es `false`; un arnés con `--no-speckit` es **degradado** y `doctor` sale 1 | `ai-hub install` (sin `--no-speckit`) |
| `speckit:installed` | Existe `.specify/init-options.json` | `ai-hub install` |
| `speckit:version` | `speckit_version` cae dentro del rango soportado (o es exactamente la que restringe `speckit.version`) | `ai-hub install` |
| `speckit:script` | El script declarado en el manifest coincide con el instalado en `.specify/init-options.json` (`sh`/`ps`) | `ai-hub install` |
| `speckit:shell` | El shell del script declarado ejecuta `echo ok` (`bash` para `sh`, PowerShell para `ps`) | Instalar Git Bash/bash, o declarar `speckit.script: ps` |
| `speckit:integrations` | `.specify/integration.json` tiene exactamente las integraciones de los destinos con Spec Kit, sin `copilot`, y la integración por defecto declarada | `ai-hub install`; si aparece `copilot`, `specify integration uninstall copilot` |
| `speckit:targets` | Informativo: `copilot: sin Spec Kit` (recibe agentes y reglas, no comandos) | — |
| `speckit:extensions` | `bug` y `assess` instalados en la versión fijada, registrados y presentes en cada destino con Spec Kit | `ai-hub install` |
| `speckit:integrity` | Cada archivo de `.specify/integrations/*.manifest.json` existe; si su hash difiere solo avisa (el próximo `init` lo sobrescribe) | `ai-hub install`; personalizar con overrides de Spec Kit, no editando plantillas |
| `speckit:collision` | Ninguna ruta de `sync.lock.json` pertenece a Spec Kit | `ai-hub sync`; no publicar skills con nombre `speckit-*` |
| `speckit:constitution` | Aviso si `.specify/memory/constitution.md` sigue siendo la plantilla | Ejecutar `/speckit.constitution` (o `/speckit-constitution`) |
| `speckit:versioning` | En un repositorio git no se ignoran la constitución, `init-options.json` ni `specs/` | Quitar esas rutas de `.gitignore` |

## Estructura instalada

```
.ai-hub/            preset materializado, manifiesto y configuración (obligatoria)
.specify/           Spec Kit: constitución, plantillas, scripts, assessments y bugs (versionado)
specs/              features de Spec Kit: spec.md, plan.md, tasks.md (versionado)
.claude/ .opencode/ .pi/ .cursor/ .github/   destinos generados según targets (ignorados)
```

Una instalación no crea `.planning/`: es estado del checkout de desarrollo del motor.

## Actualización

`ai-hub upgrade` actualiza el paquete y vuelve a sincronizar. Si un archivo ajeno que el motor necesita ya existe, no
lo edita: deja una propuesta D-65 en `.ai-hub/runs/control/state/proposals/` y `doctor` informa la capacidad como
pendiente.

**De 0.17.0 a 0.18.0:** la actualización deja `ai-hub doctor` en 1, con `hooks` y `pending`, hasta que aplicas la
propuesta D-65 de `.claude/settings.json`. Para salir:

1. mezcla sus entradas en `"hooks"` de `.claude/settings.json`, conservando las tuyas;
2. ejecuta `ai-hub sync`, que cierra la propuesta;
3. ejecuta `ai-hub doctor`, que vuelve a 0.

**A 0.19.0:** si usas `init --connect-hermes`, añade `--advisor-pending`. El par de poll heredado se retira con
`ai-hub control unenroll --legacy`.

**A 0.20.0:** el suelo de compatibilidad sube a 0.20.0. Tu `GITLAB_PROJECT_PATH` en `.ai-hub/.env` sigue
funcionando; `ai-hub tracker set-project <ruta>` lo pasa al manifiesto. Un `manifest.yaml` con `tracker.project` no
se lee por debajo de 0.20.0: para volver atrás, quita `tracker.project`, devuelve la ruta a `GITLAB_PROJECT_PATH` en
`.ai-hub/.env` a mano y ejecuta `ai-hub sync`.

**A 0.21.0:** la versión mínima compatible sube a 0.21.0. Migración sin editar nada a mano: (1) instala 0.21.0 y
ejecuta `ai-hub upgrade` (no toca `.ai-hub/.env`); (2) `ai-hub control enroll --yes` re-renderiza la skill de control
a v=4 con copia previa y conserva el bot, el `.env` y el cron; (3) `ai-hub advisor enroll` no vuelve a pedir el token
de Discord si el advisor ya tiene su bot, crea la skill del proyecto, pasa la skill compartida a v=2 con copia y
ofrece la credencial, las capacidades y la aceptación del riesgo; (4) comprueba con `ai-hub advisor enroll --check` y
`ai-hub doctor`. Rollback a 0.20.0: quita `advisor.capabilities` del manifiesto, reinstala 0.20.0 y ejecuta
`ai-hub control enroll --yes`; las claves y la skill del advisor quedan sin uso.

## Plano de control (hermes-control)

Opcional: sin `manifest.control` nada cambia. El arnés **verifica y redacta** cada decisión; una persona
**aprueba por Discord**; Hermes solo transporta el mensaje y la respuesta. El tablero es GitLab: las
7 etiquetas `ai::*`.

```yaml
# manifest.yaml
tracker: { kind: gitlab, urlEnv: GITLAB_URL, tokenEnv: GITLAB_TOKEN, project: grupo/subgrupo/proyecto }
control:
  approvers: ["<id de usuario de Discord>"]   # sin aprobadores no se aplica nada
  ttlHours: 24                               # caducidad de cada decisión
  expire: block                              # block -> ai::blocked (approval_expired) | notify
```

`.ai-hub/.env` (nunca versionado) lleva `GITLAB_URL` y `GITLAB_TOKEN`. La ruta del proyecto vive en
`manifest.tracker.project`, en claro (la parte de la URL después del host, sin `.git`); la fija el paso del tracker
de `init` o `ai-hub tracker set-project <ruta> [--verify]`, que solo escribe el manifiesto. Una instalación anterior
con `GITLAB_PROJECT_PATH` en `.ai-hub/.env` se sigue leyendo; si las dos fuentes difieren, todo falla cerrado
nombrando ambas. `doctor` y `control enroll --check` lo comprueban en la fila `tracker:project`. Cada issue de
feature lleva en su descripción `ai-hub:feature=<NNN-slug>`.

Con `tracker: { kind: github, urlEnv: GITHUB_API_URL, tokenEnv: GITHUB_TOKEN }` el tablero es GitHub: el `.env`
lleva esas dos claves y el proyecto va en `manifest.tracker.project` (`propietario/repo`; también se lee
`GITHUB_REPOSITORY` de `.ai-hub/.env`, nunca de la shell). `tick`, `decide`, `apply`, `expire`, `deliver`
y `doctor --online` usan el adaptador de GitHub (mismos contract tests que GitLab, verificados con un doble HTTP,
no contra GitHub real); la petición de cambio se nombra `PR #n`. Los PR de una issue salen de los eventos
`cross-referenced` de su línea de tiempo y el «pipeline verde» de los check runs de la cabeza del PR. La ingesta de
webhooks (`control ingest`) es de eventos de GitLab por contrato: con GitHub el evento se ignora con
`ingest_unsupported_tracker` y el tablero se lee con el poll.

- `ai-hub control tick --dry-run --online` lista el tablero (solo GET), liga issues y features por el
  marcador e informa las issues sin él.
- `ai-hub control decide --online [--format discord|json]` publica las decisiones nuevas en
  `.ai-hub/runs/control/decisions.jsonl` (ignorado) e imprime **una por ejecución** en formato Discord:
  transición, resumen, impacto, evidencia con su fuente, `aprobar <iid> <hash>` / `rechazar <iid> <motivo>` /
  `detalle <iid>` y caducidad. Repetir sin cambios no imprime nada. Una spec completa se publica para
  aprobación con su sello como hash (§5).
- Sondeo sin agente: `engine/templates/hermes/control-poll.sh`, que `ai-hub control enroll` instala en el
  perfil de control como `scripts/control-poll-<proyecto>.sh` y programa con `hermes -p <perfil de control> cron
  create "every 15m" --no-agent --script control-poll-<proyecto>.sh --deliver discord` en el job
  `<perfil de control>-poll-<proyecto>` (o `manifest.control.pollJob`; más de 63 caracteres se acortan con 8 hex
  del sha256 del id del proyecto). Su salida es un mensaje de Discord o nada.
- **Perfiles con nombre.** El perfil de control se llama `hermes-control` y el advisor `hermes-advisor` salvo que
  `manifest.control.profile` o `manifest.advisor.profile` digan otro (los elige quien instala en el paso de
  Hermes de `init`). El nombre del perfil es local de Hermes: el nombre visible del bot lo pone Discord, en la
  aplicación del bot. Varios proyectos del host pueden compartir un perfil y su bot: cada uno añade solo su script,
  su job, su ruta de GitLab y su skill (`skills/ai-hub-control-<proyecto>`, ligada a su canal), y el `.env` del
  perfil une sus canales y aprobadores.

### Webhook de GitLab → Discord

`ai-hub control ingest` recibe el payload por stdin desde la ruta de Hermes (sin agente: un script), acepta
solo eventos de issues y merge requests del proyecto de `manifest.tracker.project` (o del `GITLAB_PROJECT_PATH`
heredado), descarta duplicados por
contenido y, si una persona movió la etiqueta a mano, anula lo pendiente de esa issue: manda GitLab.

- Habilitación: el bloque `platforms.webhook` (`enabled: true`, `extra.port`) del `config.yaml` del perfil dueño
  del listener. Es el único archivo que leen a la vez el CLI de rutas y el gateway: `WEBHOOK_ENABLED` en el `.env`
  arranca el listener pero deja `webhook list`/`subscribe` fuera de servicio, así que `enroll` no lo escribe.
- Dueño del listener: con gateway propio, el perfil de control. Bajo el multiplexor (`gateway status` dice
  `via the default-profile multiplexer`) es el perfil `default`: el bloque va en su `config.yaml`, la ruta se crea
  en su store con `--route-profile <perfil de control>` y la URL es
  `/p/<perfil de control>/webhooks/ai-hub-gitlab-<proyecto>` (con el nombre por defecto,
  `/p/hermes-control/webhooks/ai-hub-gitlab-<proyecto>`).
- Ruta en Hermes, una por proyecto: `webhook subscribe ai-hub-gitlab-<proyecto> --events "Issue Hook,Merge Request
  Hook" --script gitlab-route-<proyecto>.sh --prompt "{script_output}" --deliver discord --deliver-only`
  (plantilla `engine/templates/hermes/gitlab-route.sh`), contra el dueño del listener. Un stdout vacío descarta el
  evento. Una instalación de 0.17–0.18 conserva la ruta única `ai-hub-gitlab` hasta `control unenroll --legacy`.
- En GitLab (Settings > Webhooks del proyecto): la URL que imprime `enroll`
  (`https://<host-de-hermes>:8644/webhooks/ai-hub-gitlab-<proyecto>` o, bajo el multiplexor,
  `https://<host-de-hermes>:8644/p/<perfil de control>/webhooks/ai-hub-gitlab-<proyecto>`), eventos **Issues events** (work
  items) y **Merge request events**, y el secreto en **Secret token**: GitLab lo envía en `X-Gitlab-Token` y
  Hermes lo compara.
- El secreto lo genera Hermes al suscribir la ruta y lo guarda en `webhook_subscriptions.json` (permisos
  0600) del dueño del listener; `ai-hub` nunca lo imprime ni lo guarda. Cópialo de ahí a GitLab. `ai-hub` no
  genera ni escribe ningún secreto global; si el `.env` del dueño tiene `WEBHOOK_SECRET`, el gateway lo usa como
  secreto global y pisa `platforms.webhook.extra.secret` al arrancar (`gateway/config_env.py:141`): `enroll` lo
  avisa por presencia y no lo toca. Rotación sin `--secret` en `core/SECURITY.md`.
- «Escuchando» se comprueba con `GET http://127.0.0.1:<puerto>/health`, que debe responder
  `{"status":"ok","platform":"webhook"}`; la salida de `webhook list` solo prueba que la clave existe. El sondeo
  local demuestra que el listener está levantado, no que GitLab llegue al host: eso se prueba con una entrega
  de prueba desde GitLab.
- Sin webhook alcanzable (sin VPS ni túnel), el cron de sondeo hace el mismo trabajo cada `pollMinutes`.

### Aprobaciones por Discord

### Tres aprobaciones separadas

| Aprobación | Qué autoriza | Cómo | Qué no implica |
|---|---|---|---|
| Spec | pasar la feature a `ai::in-dev` con el sello de §5 | `aprobar <iid> <sello>` | ninguna ejecución: no crea concesión |
| Ejecución | que el runner ejecute una petición concreta (contenido, proyecto, worktree, efectos, base, sello, límites y caducidad, ligados por su hash) | `aprobar <iid> <hash de la petición>`; `rechazar` la deja no consumible | ningún cambio de etiqueta; se consume una sola vez |
| Entrega | integrar la petición de cambio en draft que abre el componente de entrega | la revisión y el merge los hace una persona en el tracker (el autor elegible o, si no, el owner) | el arnés nunca aprueba ni fusiona; un rol implementer no abre la petición |

Gramática estricta (cualquier otro texto se ignora; un hash de longitud o caracteres inválidos se diagnostica como `hash_length` o `hash_charset`; con varias decisiones abiertas, una respuesta que no elige una sola no escribe nada y las nombra):

| Respuesta | Efecto |
|---|---|
| `aprobar <iid> <hash>` | 8 a 64 hex del hash de la decisión (en una spec, su sello); aplica la transición |
| `aprobar <iid> confirmar <ref>` | la referencia de 10 caracteres de esa decisión (ligada a proyecto, decisión y caducidad); aplica esa y solo esa |
| `aprobar <iid>` | solo informa a un aprobador del hash, la referencia y los comandos exactos; no escribe nada |
| `rechazar <iid> <motivo>` | cierra la decisión; la etiqueta no cambia |
| `detalle <iid>` | devuelve la evidencia completa |

- Solo cuentan los ids de `manifest.control.approvers`; con la lista vacía, `apply` sale 2.
- `ai-hub control apply --approver <id> -- aprobar 42 3f9c2a71` (la skill de Hermes pasa las palabras tras
  `--`, sin comillas) o `--reply "<texto>"` a mano. Antes de escribir relee la etiqueta (si cambió, la
  decisión se anula), revalida el sello y el WIP, y hace **un** `PUT` que añade el destino y retira las demás
  `ai::` (correcto con o sin etiquetas con alcance de GitLab Premium). Un 429 (con `Retry-After`) o una caída
  dejan la decisión pendiente, sin escritura parcial.
- Aprobar una spec deja la nota `ai-hub:approved-hash=<sello>`; el paso a `ai::in-dev` queda **preaprobado**
  por ese hash y lo ejecuta `apply --preapproved` (desde el cron) tras revalidar sello y WIP.
- Caducidad: `ttlHours` (24). `ai-hub control expire` (desde el cron): con `expire: block`, la issue pasa a
  `ai::blocked` con `approval_expired` y una nota; con `notify`, solo un aviso.
- Plantilla de la skill de respuestas: `engine/templates/hermes/SKILL.md` (solo ejecuta `apply` y devuelve su
  salida sin parafrasear).

### Evidencia, sello y endurecimiento

- **Rango de la evidencia.** Un run local (`.ai-hub/runs`) manda. Si no hay, el tick lee la última línea
  `AI-HUB-STATUS` válida de las notas de la issue o de sus MR (motor en otro host) y la marca `remote`:
  el mensaje dice "declarado por el motor, no verificado por el arnés". Un `VERIFIED` remoto no propone
  `ai::done` hasta que el pipeline del MR está en `success` (rango `pipeline`). Una línea mal formada se ignora.
- **`--ref <rama>`** (`tick`, `decide`, `apply`): el sello se calcula con `git show <rama>:specs/<feature>/…` en el
  espejo, sin checkout; mismo algoritmo y mismo vector de §5.
- **`doctor --online`** añade `tracker:scope`: avisa si el token tiene `write_repository`, un rol Developer o
  superior (puede hacer push) o caduca en menos de 14 días; sin endpoint de introspección lo dice y no supone.
- **`apply --verify-message`** no está disponible: releer el mensaje en Discord exige un endpoint que no se ha
  verificado (PENDIENTE). La aprobación se valida con la gramática, el hash y `manifest.control.approvers`.
- Rotación de las tres credenciales del plano de control: `SECURITY.md`.

### Enrolar Hermes

`ai-hub control enroll` instala el lado operativo en Hermes (≥ 0.23.0). Sin `--yes` ni `--check` solo imprime
el plan. Busca el CLI en este orden: `--hermes <ruta>` (exclusivo), `HERMES_BIN`, el `PATH` (en Windows también
`.exe`, `.cmd`, `.bat`) y las ubicaciones de instalación (instalador nativo `%LOCALAPPDATA%\hermes\bin\hermes.exe`
o `~/.hermes/bin/hermes`, pipx, pip `--user`, npm). Si no lo encuentra, sale 2 listando todas las rutas
probadas; con una versión más antigua, sale 1 nombrando la encontrada y la mínima.

```bash
npx ai-hub control enroll              # plan, sin cambios
npx ai-hub control enroll --yes        # crea solo lo que falta: perfil, skill, scripts, cron, webhook
npx ai-hub control enroll --yes --webhook-owner default   # consiente escribir el config.yaml del perfil default
npx ai-hub control enroll --check      # solo lectura: perfil, credenciales por presencia, webhook escuchando
```

- Perfil propio: `hermes profile create <perfil de control> --no-skills` (`hermes-control` por defecto), con su
  propio bot de Discord. `enroll` se niega si el perfil comparte `DISCORD_BOT_TOKEN` con otro perfil (dos perfiles
  con un mismo bot colisionan); otro proyecto que usa el mismo perfil comparte su bot, no lo duplica.
- Imprime la ruta del `.env` del perfil (`<hogar de Hermes>/profiles/<perfil de control>/.env`), nunca su contenido.
- `--check` comprueba que el canal y los aprobadores de este proyecto **están** en `DISCORD_ALLOWED_CHANNELS` y
  `DISCORD_ALLOWED_USERS` (otros proyectos del perfil pueden añadir los suyos).
- Nunca pasa `--secret` ni imprime la salida de `webhook subscribe`: el secreto lo genera Hermes.
- **Orden:** perfil, identidad, skill, scripts y cron primero; después el webhook. Si el webhook falla, el plano
  de control ya funciona por el tick.
- **Webhook:** escribe `platforms.webhook` (`enabled: true`, `extra.port`, 8644 por defecto) en el `config.yaml`
  del dueño del listener, conservando claves y comentarios; nunca escribe un secreto, `INSECURE_NO_AUTH` ni
  `extra.host`. Un perfil con `WEBHOOK_ENABLED`/`WEBHOOK_PORT` en el `.env` (versiones anteriores) los migra al
  bloque tras copiar el `.env` a `.env.pre-ai-hub[.n]` y retira solo esas dos líneas; un `WEBHOOK_SECRET` queda
  intacto. `platforms.webhook.enabled: false` se respeta como exclusión. Después suscribe la ruta, reinicia el
  gateway si hace falta y espera a que `GET /health` responda. Re-ejecutarlo deja el archivo byte a byte igual.
- **Dueño compartido:** si el listener es del perfil `default`, escribir su `config.yaml` activa la plataforma
  para todos los perfiles que sirve su gateway. `--yes` solo no lo hace: el webhook queda `pendiente` con la
  acción `ai-hub control enroll --yes --webhook-owner default`. Con `--webhook-owner default` (o aceptando la
  pregunta interactiva que lo nombra) se copia su `config.yaml` a `config.yaml.pre-ai-hub[.n]` antes de escribir.
  Un `--webhook-owner` que no coincide con el dueño detectado no escribe nada.
- **Reinicio compartido:** reiniciar el gateway del perfil `default` corta las sesiones activas de todos los
  perfiles que sirve. `enroll` lo avisa antes del único reinicio; `--dry-run` y `--check` muestran el aviso y el
  comando sin reiniciar. Sin nada que recargar, no reinicia ni avisa.
- **Sin gateway instalado:** el webhook es «no verificable»: sale 0, instala el cron, no escribe el bloque ni la
  ruta y propone `hermes gateway install`. Un gateway instalado y parado se reinicia una vez, avisando; si no
  levanta, sale 1 con `hermes gateway restart`.
- **Identidad:** el perfil recibe un bloque gestionado en `SOUL.md` entre
  `<!-- ai-hub:soul:begin v=1 sha256=… -->` y `<!-- ai-hub:soul:end -->`. El perfil que crea esta misma
  ejecución se adopta sin preguntar, también sin terminal; un perfil existente sin marcas solo se adopta en el
  paso interactivo. La primera adopción guarda el original en `SOUL.md.pre-ai-hub`; si ese nombre ya tiene otro
  contenido, usa `SOUL.md.pre-ai-hub.<n>`. Las copias nunca se sobrescriben. Un bloque editado no se toca: queda
  `pendiente` y la acción empieza por apartar el archivo.
- **Comprobación:** `enroll --check` verifica perfil, `.env`, claves de Discord, canal y aprobadores frente a
  `manifest.control`, skill, scripts, identidad, plataforma webhook, ruta, cron, modelo y gateway. El webhook
  cuenta como presente solo si el `config.yaml` del dueño lo habilita y el puerto responde a `GET /health`;
  «declarado pero no escucha» falla con la acción de reinicio. Es de solo lectura: únicamente ejecuta
  `--version`, `webhook list`, `cron list` y `gateway status`, y sondea el puerto local. Sale 0 si el perfil
  está completo, 1 si falta algo y 2 sin Hermes. El modelo y un gateway no instalado se muestran como
  «no verificable» y no fallan; un gateway instalado y parado sí, con `hermes gateway restart` como acción.
- **`manifest.control.channelId`** guarda el canal de control y debe coincidir con `DISCORD_HOME_CHANNEL`; el
  canal también debe estar en `DISCORD_ALLOWED_CHANNELS`. Los aprobadores de `manifest.control` se comparan con
  `DISCORD_ALLOWED_USERS`.

**Recuperación.** La conexión queda guardada cuando el `.env` del perfil tiene `DISCORD_BOT_TOKEN` y existe
`manifest.control`. Antes de ese punto se retoma con `init`; después, con `control enroll --yes`.

| Punto de interrupción | Acción |
|---|---|
| Perfil creado, sin copia de identidad | Aparta `SOUL.md` y retoma la conexión con `init`. |
| Copia escrita, sin bloque | Retoma la conexión: la copia idéntica completa la adopción sin preguntar. |
| Bloque escrito, Discord sin guardar | Retoma la conexión. |
| Discord guardado, `manifest.control` ausente | Retoma con el mismo token; la línea del token no cambia. |
| Ruta o cron fallaron | `ai-hub control enroll --yes`; solo crea lo que falte. |
| `profile create` falló | Retoma la conexión: no hay nada persistido. |
| Identidad editada o sin adoptar | Aparta `SOUL.md` y ejecuta la acción del punto de guardado. |
| Gateway instalado y parado | `hermes gateway restart`. |

**Recuperación del webhook.** El tick sigue ingiriendo mientras el webhook está caído.

| Síntoma | Acción |
|---|---|
| Puerto ocupado por otro proceso (`/health` responde con otro documento) | Libera el puerto o cambia `platforms.webhook.extra.port` en el `config.yaml` del dueño y repite `enroll --yes`. |
| Declarado pero no escucha | `hermes gateway restart` (o `hermes -p <perfil de control> gateway restart` con gateway propio) y revisa el log del gateway. |
| Gateway parado | `hermes gateway restart`; `enroll --yes` lo intenta una vez avisando antes. |
| Sin gateway instalado | `hermes gateway install`; el webhook queda «no verificable» hasta entonces. |
| Webhook `pendiente` por el dueño compartido | `ai-hub control enroll --yes --webhook-owner default`, sabiendo que activa la plataforma y reinicia el gateway de todos los perfiles. |
| GitLab no llega (firewall, NAT o sin túnel) | El sondeo local no lo detecta: abre el puerto o usa un túnel y envía una entrega de prueba desde GitLab. |

Cada acción termina en `ai-hub control enroll --check` = 0.

### La raíz es un dato de la instalación

La raíz del proyecto es la de la instalación: la que usan `init`, `install` y `enroll` (`init` puede fijarla con
`--dir` o `AI_HUB_DIR`). Se guarda en forma canónica (ruta real, absoluta, con `/` y sin separador final) solo en las
skills de cada proyecto y en el script del poll; nunca en `.env`, `config.yaml` ni `SOUL.md`, y nunca sale de un
mensaje de Discord ni de un argumento de la skill. Una raíz con comilla simple, salto de línea o un carácter de control
se rechaza con código 2 antes de escribir nada en Hermes. Cada comando de skill lleva `--project <id>`: si la carpeta
contiene otro proyecto sale 2 con `project_mismatch` sin escribir nada.

**Proyecto movido.** Si mueves o renombras la carpeta, la skill sigue apuntando a la raíz vieja y su comando falla en
`cd` sin escribir nada. `ai-hub control enroll --check` y `ai-hub advisor enroll --check` lo dicen en la fila `root`
(«la skill registra X y la raíz actual es Y»). Desde la carpeta nueva ejecuta `ai-hub control enroll --yes` y
`ai-hub advisor enroll`: sustituyen las skills con copia previa.

**bash en Windows.** Hermes ejecuta los comandos de las skills con bash en todas las plataformas: en Windows, el de
Git for Windows; en Linux y macOS, `bash` en el `PATH`. Las skills son POSIX `sh` y nunca pasan por PowerShell. La fila
`shell` de los dos `--check` busca bash donde lo busca Hermes y falla si no está (en Windows nombra Git for Windows; un
`$SHELL` dash o zsh sin bash no basta).

### Un bot por host

Cada host tiene su propio bot de Discord y sus propios perfiles. El mismo token en dos perfiles del mismo host se
rechaza nombrando el perfil dueño. El mismo bot en dos hosts no está soportado: no hay latido (heartbeat) entre hosts
y los dos responderían en el canal. En otro PC, instala con su propio bot y retira el anterior con
`ai-hub control unenroll --yes`. Un segundo host arranca con todas las capacidades del advisor desactivadas hasta que
verifica sus propios checks.

### Escritura del advisor (0.21.0)

El advisor puede crear issues (`issue_create`) y añadir notas (`issue_note`) en GitLab solo tras la confirmación del
autor, con tres condiciones que se dan en `ai-hub advisor enroll` (o en el paso de control de `init`, después del
paso del tracker):

1. **Credencial del tracker** del advisor para este proyecto, en el `.env` del perfil del advisor como
   `AI_HUB_TRACKER_URL_<ID>` y `AI_HUB_TRACKER_TOKEN_<ID>`. Si `.ai-hub/.env` tiene el token del tracker del proyecto y
   el advisor aún no tiene credencial para el proyecto, AI-Hub **copia** ese token sin preguntar (en una terminal, con
   alguna bandera de paso o en el paso de control de `init`). Un token propio entra solo con `--tracker-token-stdin`, y
   `--use-project-token` reemplaza o renueva la copia. Sin terminal y sin banderas no se copia nada, y una credencial
   que ya existe no se reemplaza sola. `credential_reuse` pasa si la credencial es el token del proyecto o la de otro
   proyecto del mismo advisor, y falla si repite otra clave del `.env` del advisor (`DISCORD_BOT_TOKEN`) o cualquier
   valor de otro perfil, incluido `default`. Los comandos `draft` y `confirm` nunca cargan `.ai-hub/.env`: usan la
   copia.
2. **Capacidades** declaradas en `manifest.advisor.capabilities` (`--capabilities issue_create,issue_note`), saltables.
   `repo_read` y `execution_request` no se pueden declarar.
3. **Aceptación del riesgo de usuario compartido** (`--accept-shared-user-risk`), saltable: el advisor y el control
   corren con el mismo usuario del sistema; si Hermes le da una terminal, el agente del advisor podría leer otros
   archivos de ese usuario.

**Token compartido: misma identidad, no aislamiento.** Con la copia, el advisor actúa en GitLab con la misma identidad
y el mismo alcance que el token del proyecto, y la salida del nivel activo lo dice («con la identidad del proyecto en
GitLab»). Revocar el token del proyecto revoca también al advisor: la revocación queda acoplada. Compartir el token no
es aislamiento ni añade ningún límite, y por sí solo no habilita ninguna capacidad: siguen haciendo falta las
capacidades declaradas y la aceptación del riesgo. La copia no sigue sola al token del proyecto cuando este rota:
`ai-hub advisor enroll --check` compara la copia en memoria y avisa sin mostrar valores, `ai-hub advisor enroll
--use-project-token` la renueva y `--check --online` detecta una copia que el tracker ya no acepta. `ai-hub doctor`
solo comprueba presencia y toma el origen (`own` o `project`) del registro local, sin leer `.ai-hub/.env`: es una
limitación aceptada, porque no puede saber si la copia está desactualizada.

Con las tres y los checks locales en verde (`profile_separate`, `credential_present`, `credential_reuse`,
`no_control_path`, `allowlist`, `skill_current`, `shell`, `tracker_supported`, `project_resolves`; y
`credential_online` con `--online`), el advisor queda **«activo, nivel local, riesgo de usuario compartido
aceptado»**. Esa etiqueta no significa aislamiento: no demuestra que el advisor no pueda leer otros archivos del
usuario; eso lo medirá la verificación 2.3/2.8, que sigue pendiente, y `repo_read` y `execution_request` siguen
desactivadas. El registro del nivel es de este host y esta versión de Hermes; `ai-hub advisor enroll --revoke` lo
borra, y un resultado 2.3/2.8 que muestre acceso al `.env` de control lo anula. Cada confirmación lo recalcula, con un
límite de 10 escrituras por hora y proyecto.

En el canal, la skill del proyecto (`ai-hub-advisor-<proyecto>`) ejecuta solo `ai-hub advisor draft` y
`ai-hub advisor confirm --project <id>`: el borrador muestra un token de 10 caracteres válido una hora y de un solo
uso, y la issue se crea con `ai::todo` y una nota de origen. Los borradores viven fuera del repositorio, en
`<hermes>/profiles/<advisor>/ai-hub-private/<proyecto>/` (o bajo `AI_HUB_PRIVATE_DIR`). Solo GitLab: con un tracker
GitHub el advisor queda inerte (`tracker github sin cliente del advisor`).

`ai-hub advisor draft` comprueba la capacidad antes de guardar: sin ella (sin el registro local del nivel o sin
`manifest.advisor.capabilities`) sale 1 con `capability_disabled: <capacidad> desactivada (<motivo>); no se guarda nada
· ai-hub advisor enroll`, sin archivo ni token. Para activar la creación de issues en un proyecto ya inscrito:

```bash
npx ai-hub advisor enroll --capabilities issue_create --accept-shared-user-risk
```

(sin credencial del advisor, se copia el token del proyecto; con `--tracker-token-stdin` si prefieres un token propio). La skill pasa siempre
`--author auto` y `--channel` con el canal fijo del proyecto: AI-Hub resuelve el autor del único id de
`DISCORD_ALLOWED_USERS` del advisor, solo si no hay `DISCORD_ALLOWED_ROLES`; con varios usuarios, con roles o sin
allowlist, sale 1 con `author_ambiguous` sin guardar ni enviar nada. Un hilo cuyo padre es el canal del proyecto cuenta
como el canal. `advisor enroll` escribe además `DISCORD_NO_THREAD_CHANNELS` en el `.env` del advisor (solo ids de canal;
ver `core/SECURITY.md` › Credentials the package writes) para que la @mención no abra un hilo nuevo; reinicia tú el
gateway del perfil después. `ai-hub doctor` informa `advisor:skill` (aviso si la skill del proyecto difiere de la
plantilla o no lleva la marca; FAIL si falta) y `advisor:threads`.

**Rol mínimo en GitLab.** La credencial del advisor necesita el rol **Guest** en el proyecto (la tabla de permisos de
GitLab da a Guest «Create issues» y «Leave comments») y un token con el scope `api` (`read_api` es solo lectura).
Fuentes: <https://docs.gitlab.com/user/permissions/> y <https://docs.gitlab.com/security/tokens/access_token_scopes/>.

### Despacho desde issues (opt-in)

Apagado por defecto: sin `control.dispatch` nada cambia y `ai-hub control dispatch` sale 0 sin imprimir, sin
llamar al tracker y sin escribir.

```yaml
control:
  dispatch:
    enabled: true
    since: "2026-12-17T10:00:00.000Z"   # lo fija --enable; las issues anteriores necesitan --adopt
    everyMinutes: 15                   # opcional; por defecto, la cadencia del poll
    maxRounds: 2                       # opcional; nunca por encima de loop.converge.max_rounds del motor
    isolation:                         # obligatorio para reclamar: el proveedor donde corre el harness
      provider: docker
      image: harness-sandbox:1         # una imagen tuya con git y el harness instalados
      network: bridge                  # 'host' se rechaza
      env: [CLAUDE_CODE_OAUTH_TOKEN]   # solo nombres de la allowlist: CLAUDE_CODE_OAUTH_TOKEN o ANTHROPIC_API_KEY
```

| Comando | Qué hace |
|---|---|
| `ai-hub control dispatch --enable` | exige `control.labels.mode: unprotected` (si no, sale 2 sin tocar el manifiesto); `enabled: true` y `since` = ahora solo la primera vez (repetir o reactivar no mueve `since`); re-sella `sync.lock.json`; nombra el job `<perfil>-dispatch-<proyecto>` y el script `control-dispatch-<proyecto>.sh` que creará `ai-hub control enroll --yes` |
| `ai-hub control dispatch --disable` | `enabled: false` (conserva `since` y re-sella el lock): sin reclamos, peticiones ni lanzamientos nuevos; un run ya arrancado sigue hasta su fin |
| `ai-hub control dispatch --adopt <iid>` | incorpora una issue anterior a `since` o sin fecha de creación, sin tocarla. Ejemplo: `ai-hub control dispatch --adopt 1688` |
| `ai-hub control dispatch --verify-isolation` | ejecuta las sondas del proveedor con un HOME y credenciales centinela temporales y un remoto local, y registra el resultado en `.ai-hub/runs/control/state/isolation.json` con las versiones y el hash de la configuración |
| `ai-hub control dispatch` | una invocación del despachador (la que corre el job): una sola acción sobre la issue de menor iid, bajo el lock `dispatch` |

El mapeo de una issue sin marcador vive en `.ai-hub/runs/control/state/dispatch.json` (solo lo escribe el
despachador; un registro corrupto o de versión más nueva se detiene con `dispatch_registry`). El tick lo lee como
segunda fuente después de `ai-hub:feature=`; si los dos nombran features distintas, la issue queda sin mapear con
`mapping_conflict`. La feature y el sello de una issue despachada se leen del árbol confirmado de la rama de su
asociación, nunca del checkout de control. `decide` no publica nada para ella mientras haya una petición pendiente o
aprobada sin consumir, un run en `launching` o `running`, o falte el cierre aceptado de su ronda actual, y la
decisión lleva su ronda; `apply` rechaza con `stale_round`, sin escribir, una decisión de otra ronda o de una ronda
sin cierre aceptado. Tick y decide no proponen para estas issues las transiciones hacia `ai::in-review`, `ai::done` ni
`ai::blocked`.

**Activación, paso a paso.**

1. Declara `control.dispatch.isolation` y ejecuta `ai-hub control dispatch --verify-isolation`. Las sondas comprueban,
   dentro del proveedor, que un `.ai-hub/.env` centinela temporal, el original si existe y el `.env` de un
   `HERMES_HOME` temporal no se leen, y que un push a un remoto local que acepta desde fuera (solo con el credential
   store centinela) falla dentro por falta de credenciales, con las refs idénticas, la sonda terminada con todas sus
   claves y ningún centinela en la salida. Nunca toca el `~/.git-credentials`, el `~/.gitconfig` ni el agente SSH
   reales. **Riesgo residual:** Docker no limita la salida de red; el aislamiento cubre archivos y credenciales
   montadas, no servicios alcanzables por red.
2. Declara `control.labels.mode: unprotected` (las transiciones mecánicas se escriben con relectura y nota; con el modo
   por defecto, `withhold`, el despacho no avanza y `--enable` se rechaza). `ai-hub control dispatch --enable` fija `since`. Sin una verificación vigente, cada invocación informa
   `isolation_unverified` una vez y no reclama, no pide ni lanza nada.
3. `ai-hub control enroll --yes` crea, solo con el despacho activado, el script gestionado
   `control-dispatch-<proyecto>.sh` (ejecuta únicamente `npx --no-install ai-hub control dispatch`) y el job sin
   agente `<perfil>-dispatch-<proyecto>` cada `everyMinutes`, con salida a Discord. `enroll --check` comprueba el job
   y el script, e informa `dispatch: disabled` cuando el despacho está apagado.
4. Si cambia la versión del proveedor o del harness, la imagen, un montaje, la red, la lista de variables o el perfil,
   la verificación vence (`ai-hub doctor` nombra la pieza en `control:dispatch` sin ejecutar sondas) y hay que volver
   al paso 1.
5. `ai-hub control dispatch --disable` detiene reclamos, peticiones y lanzamientos; el job sigue y no hace nada.

**El recorrido de una issue.** El despachador reclama la issue (`ai::todo` → `ai::in-spec`, con worktree y rama de
la asociación), pide la ejecución de la etapa con un task file temporal cuyo SHA-256 entra en el hash de la petición,
y lanza el runner solo tras `aprobar <iid> <hash>`. El runner corre el harness dentro del proveedor, sobre un clon del
worktree, y el despachador evalúa el cierre: ramas sin divergencia, ningún push, cambios dentro de los efectos de la
plantilla y un cierre aceptado. Una feature pasa por tres respuestas humanas (ejecución de autoría, spec, ejecución de
implementación) más el merge; una constitution, por una ejecución más el merge. La entrega (`ai-hub delivery open
<iid>`) es el único camino de push: sin forzar, abre la petición de cambio en draft y la issue pasa a
`ai::in-review`; `ai::done` solo llega con el merge que hace una persona.

**El caso #1688.** Una issue creada antes de `since` se adopta con `ai-hub control dispatch --adopt 1688`. Si su
cuerpo no trae marcador, la autoría de triage decide la pista y escribe `.ai-hub/work/issue-1688/triage.md` con
`track:`; una pista `constitution` escribe solo `.specify/memory/constitution.md` y va a entrega sin spec.

**Proyecciones en el worktree y en el espacio aislado.** Al reclamar, el despachador ejecuta `ai-hub sync` dentro del
worktree para que su contexto canónico exista; el runner copia esas proyecciones (los archivos de `sync.lock.json`)
al clon aislado antes de lanzar el harness. Las proyecciones siguen gitignoreadas y no entran en el commit.

**Qué versiona un consumidor para el despacho.** Un clon de la rama lleva `manifest.yaml`, `.ai-hub/` (salvo `.env`
y `runs/`) y `.specify/`, pero no las proyecciones de los destinos (`.claude/`, `.opencode/`, `.pi/`, `.cursor/`,
`.github/{skills,agents,instructions}/`), que `init` deja en `.gitignore`. El contexto canónico del clon falla con
`projection_missing` hasta ejecutar `ai-hub sync` dentro de él; el consumidor no necesita versionar las proyecciones.

### Retiro de lo que AI-Hub escribe en el host

Todo lo que la instalación deja en Hermes, fuera del repositorio, tiene un comando que lo retira. `ai-hub control unenroll` (por defecto `--dry-run`; aplica con `--yes`) solo toca lo que pertenece a esta raíz: un script cuyo `REPO=` es otra raíz se nombra y no se modifica.

| Artefacto en el host | Lo escribe | Se retira con |
|---|---|---|
| Script y job del poll de este proyecto (`control-poll-<proyecto>.sh`, `<perfil>-poll-<proyecto>`) | `init`, `control enroll --yes` | `ai-hub control unenroll --yes` |
| Script y job del despacho de este proyecto (`control-dispatch-<proyecto>.sh`, `<perfil>-dispatch-<proyecto>`) | `control enroll --yes` con el despacho activado | `ai-hub control unenroll --yes` (también si el despacho ya se desactivó y el script sigue) |
| Par heredado `control-poll.sh` / `ai-hub-control-poll`, ruta `ai-hub-gitlab` y skill `ai-hub-control` (0.17–0.18) | versiones anteriores | `ai-hub control unenroll --yes --legacy` (solo si su `REPO=` o `cd` es esta raíz) |
| Ruta de GitLab de este proyecto (`ai-hub-gitlab-<proyecto>`) | `init`, `control enroll --yes` | `ai-hub control unenroll --yes` |
| Skill de este proyecto (`skills/ai-hub-control-<proyecto>`) | `init`, `control enroll --yes` | `ai-hub control unenroll --yes` |
| Marca de aviso único del poll (`scripts/.<script>.orphan-notified`) | el propio script | `ai-hub control unenroll --yes`, o sola al volver el proyecto |
| Skill del advisor de este proyecto (`skills/ai-hub-advisor-<proyecto>`) | `init`, `advisor enroll` | `ai-hub control unenroll --yes` (solo si su `cd` es esta raíz) |
| Perfil de control (identidad, skill, `.env`) | `init`, `control enroll` | `ai-hub control unenroll --yes --delete-profile control`, con confirmación |
| Perfil del advisor (identidad, skill, `.env`) | `init`, `advisor enroll` | `ai-hub control unenroll --yes --delete-profile advisor`, con confirmación |
| Bloque webhook del `config.yaml` del dueño del listener | la persona, al aplicar la propuesta D-65 | la persona (configuración ajena: AI-Hub nunca la edita) |

**Job huérfano de un proyecto que ya no existe.** Si el proyecto se borró o se movió, ningún comando de AI-Hub corre en su raíz, así que su job sigue en Hermes. Límpialo a mano: `hermes -p <perfil> cron pause <job>` (verificado desde Hermes 0.23.4) y, tras comprobarlo, `hermes -p <perfil> cron remove <job>` (el borrado no está verificado en Hermes). `ai-hub doctor` desde cualquier otro proyecto del host lo informa como huérfano. `ai-hub purge` borra solo el repositorio: retira antes el proyecto del host con `control unenroll`.

### Provisión de Discord

El paquete **no** crea aplicaciones, bots ni canales: los provisiona la persona. El único token que escribe es el
que la persona teclea en el paso de conexión de `init` (abajo), y solo en el `.env` del perfil de control
(`hermes-control` salvo que `manifest.control.profile` diga otro). El nombre del perfil es local; el nombre
visible del bot es el de la aplicación en Discord.

1. **Aplicación:** en el portal de desarrolladores de Discord (`discord.com/developers/applications`), *New
   Application* (por ejemplo, "ai-hub control").
2. **Bot:** pestaña *Bot*; activa *Message Content Intent* (Hermes lee el texto de las respuestas).
3. **Token:** *Reset Token* y cópialo una sola vez a `DISCORD_BOT_TOKEN` en el `.env` del perfil. No lo pegues
   en el chat, en issues ni en `.ai-hub/.env`.
4. **Invitar el bot:** *OAuth2 → URL Generator* con el scope `bot` y los permisos *View Channels*, *Send
   Messages* y *Read Message History*; abre la URL e invítalo al servidor. Crea un canal solo para el control.
5. **Ids:** activa el *Modo desarrollador* de Discord (Ajustes → Avanzado). Clic derecho en el canal → *Copiar
   ID* → `DISCORD_ALLOWED_CHANNELS`. Clic derecho en cada aprobador → *Copiar ID de usuario* →
   `DISCORD_ALLOWED_USERS` y, con los mismos ids, `manifest.control.approvers`.

| Variable | Dónde va | Quién la escribe |
|---|---|---|
| `DISCORD_BOT_TOKEN` | `.env` del perfil de control | la persona (paso 3) |
| `DISCORD_ALLOWED_USERS` | `.env` del perfil de control | la persona (paso 5) |
| `DISCORD_ALLOWED_CHANNELS` | `.env` del perfil de control | la persona (pasos 4 y 5) |
| `manifest.control.approvers` | `manifest.yaml` del proyecto (versionado; no es secreto) | la persona |
| `GITLAB_URL`, `GITLAB_TOKEN` | `.ai-hub/.env` (ignorado) | la persona |
| `manifest.tracker.project` | `manifest.yaml` del proyecto (versionado; no es secreto) | la persona (paso del tracker o `ai-hub tracker set-project`) |

Las variables de Discord **nunca** van en `.ai-hub/.env`, y las de GitLab nunca en el `.env` del perfil.
Después: `npx ai-hub control enroll --check`.

**Canal de control.** Crea un canal de texto para el control o usa `#general`, que existe en todo servidor
nuevo. Copia el id del **canal**, no el del servidor ni el de tu usuario: *Modo desarrollador* → clic derecho
en el canal → *Copiar ID*. El paso acepta también el nombre con o sin `#`, sin distinguir mayúsculas. Si el
mismo nombre existe en varios servidores, muestra servidor, canal e id y pide el id; si solo hay un canal de
voz con ese nombre, lo declara incompatible.

**Si Discord rechaza una comprobación**, el paso muestra un diagnóstico por campos
(`operation`, `status`, `class`, `code`) y nunca el cuerpo, las cabeceras ni el token. Qué hacer según la clase:

| Respuesta | Qué se sabe | Acción |
|---|---|---|
| 401 | El token no autentica | Copia uno nuevo con *Reset Token*. |
| 403 | Discord niega al bot el acceso a ese id; la causa exacta no se determina con esta respuesta | Revisa la invitación y los permisos; corrige el id si procede. |
| 404 | Ningún canal con ese id es visible para el bot | Comprueba que copiaste el id del canal; si el diagnóstico identifica un servidor o el propio bot, usa el id del canal. |
| 429 | La consulta está limitada; el dato puede ser correcto | Reintenta más tarde; no cambies una respuesta correcta. |
| 5xx | Discord falla temporalmente | Reintenta; no cambies una respuesta correcta. |
| timeout o red | No se pudo comprobar | Reintenta; con un id numérico el paso ofrece guardarlo sin validar. |

La lista de servidores vacía prueba que el bot no está en ningún servidor; el paso lo dice y enlaza la
invitación. Los mensajes basados en el `code` concreto de Discord no se implementaron: no había una sonda
autorizada que registrara esa combinación de operación, estado y código.

### Conectar desde `init`

Si `init` (asistente interactivo) detecta Hermes ≥ 0.23, su última pregunta ofrece conectar el plano de control.
Vacío = saltar, sin escribir nada. Si aceptas, primero los **nombres** del perfil de control y del advisor
(minúsculas, dígitos y guiones, distintos entre sí y nunca `default`; Enter = `hermes-control` y
`hermes-advisor`); se muestran con sus rutas, el job y el script antes de escribir nada en Hermes y no entran en
el hash del plan. El nombre es local de Hermes: el que ve la gente en Discord lo pone la aplicación del bot. Después,
todo es obligatorio y en este orden: el **token de TU bot** (entrada
enmascarada; Discord lo valida antes de guardarlo y un token rechazado nunca se guarda), el **canal** de control
(id o nombre; el bot tiene que verlo), **tu id de usuario** como aprobador y el TTL y la expiración (24 h y
`block` por defecto). Cancelar en cualquier momento no deja nada escrito.

Después, sin pasos manuales: crea el perfil de control si no existe (`hermes profile create … --no-skills`, nunca un
clon), escribe el token y las listas de canal y aprobador en el `.env` del perfil (con el mismo bot de otro
proyecto, las une), escribe `manifest.control` (con `profile` si el nombre no es el de por defecto),
ejecuta `control enroll --yes`, reinicia el gateway de Hermes si está instalado y termina con un resumen de 5
líneas. Un token que ya usa otro perfil se rechaza (el gateway no puede servir dos perfiles con el mismo bot); un
perfil con otro bot no se sobrescribe sin tu confirmación. Si diste una idea en el asistente y no existe
`IDEA.md`, la deja en la raíz enlazada a `backlog/seed.md`.

Sin terminal, `--yes` no pregunta. Para conectar sin preguntas, el token entra **solo por stdin**:

```bash
npx ai-hub init --yes --connect-hermes --advisor-pending --discord-channel <id> --approver <id-de-usuario> --discord-token-stdin < token.txt
```

`--advisor-pending` es obligatorio: sin terminal solo entra un token (el del control) y el advisor queda pendiente
hasta `ai-hub advisor enroll`; sin el flag, `init` sale 2 sin escribir nada y nombra la alternativa (ejecutar
`ai-hub init` en una terminal para dar los dos tokens). `--control-profile <nombre>` y `--advisor-profile <nombre>`
eligen los perfiles (por defecto `hermes-control` y `hermes-advisor`) y se validan antes de aplicar.
`--discord-token <valor>` se rechaza (exit 2). Sin red para validar el token hace falta `--allow-unvalidated`;
para sustituir otro bot del perfil, `--reconfigure-hermes`.

## Codex

Codex es un destino **opt-in**. El menú de clientes de `init` lo ofrece junto a los cinco destinos por defecto,
pero **siempre desmarcado**, aunque su binario esté instalado, y su descripción nombra los límites. `init --yes` sin
`--targets` sigue eligiendo los cinco por defecto (`claude`, `opencode`, `pi`, `cursor`, `copilot`). Codex también
se elige con `--targets` (junto a un destino con Spec Kit, o con `--no-speckit`) o desde `.ai-hubrc.json`.

Lo que recibe: skills en `.agents/skills`, agentes en TOML en `.codex/agents` y las instrucciones en la región
gestionada del `AGENTS.md` raíz, todo en `sync.lock.json`. Sus límites:

- **sin hooks:** no hay un formato de hooks verificado para Codex, así que las guardias no corren ahí;
- **sin Spec Kit:** los comandos `/speckit…` se ejecutan en otro cliente o por la CLI;
- **capacidades de agente no aplicadas:** el TOML no restringe lo que un agente puede escribir.

Con `codex` declarado, `ai-hub doctor` añade una fila informativa `targets:codex` que nombra esos límites y nunca
falla. Elegir o no Codex no cambia ni un byte de lo que generan los otros cinco destinos. La paridad completa (hooks
verificados por versión e integración de Spec Kit) queda para otro change, verificado contra Codex real.

## Verificación (taller)

- `npm test` es el gate: `vitest run --maxWorkers=1`, el mismo comando que corre `prepublishOnly`
  (`build` + `manifest:build` + `npm test`). Serial a propósito: la verificación no depende de la carga de la
  máquina.
- En un checkout dentro de OneDrive el gate completo tarda **~20 min**. No lo lances en paralelo con otra suite
  (ni con otra copia del gate): los tests que hacen `init` de un consumidor y un `doctor` completo compiten por
  disco y memoria y expiran.
- `npm run test:fast` (`vitest run`, en paralelo) es solo para iterar en local; no sustituye al gate.
- `tests/speckit-real.test.ts` usa uv y Spec Kit reales con una caché uv propia en `<tmpdir>/ai-hub-test-uv-cache`, que
  persiste entre corridas. Antes de usarla, comprueba que las extensiones empaquetadas de `specify-cli` conservan sus
  comandos; si alguna copia perdió archivos, avisa (`speckit-real: caché de uv dañada`) y la descarta para que uv la
  reconstruya.
- **Sondas de terminal real (Windows).** `tests/idea-input-pty.test.ts` (proyecto `integration`) usa `node-pty`,
  que **no se declara en `package.json`**: en `devDependencies` un fallo de node-gyp abortaría `npm install`, y
  en `optionalDependencies` viajaría al consumidor. Para habilitar la cobertura de ConPTY:
  `npm install --no-save node-pty` (no toca `package.json` ni `package-lock.json`). Sin el módulo, esas sondas se
  saltan con el motivo exacto. Toda sonda PTY pasa por `withPty` (`tests/pty-harness.ts`): timeout de 45 s, kill
  del hijo y comprobación de que no queda proceso vivo (`taskkill /F /T` en Windows).

## Lo que no viaja en el paquete

Todo lo que el consumidor usa llega con `npm i`. La única excepción declarada es
`scripts/upstream-watch.mjs`, la vigilancia del upstream (Spec Kit y dist-tags de npm): es una
herramienta del taller del mantenedor, vive fuera de `core/` y no está en `files`.

## Seguridad

Ver `SECURITY.md`: cómo informar una vulnerabilidad, alcance y rotación de credenciales.

## Procedencia de activos

Ver `NOTICE.md` para el origen de skills y agentes reutilizados.

## Licencia

MIT. Copyright (c) 2026 Daner Alejandro Salazar Colorado.
