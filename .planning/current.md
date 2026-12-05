# Estado de la sesión — cierre de `named-hermes-profiles` — 2026-12-05

- **Rama:** `codex/harden-harness-orchestration`, HEAD `3680d80`, igual a origin. No hay commits nuevos: todo el trabajo está en el árbol, sin commit. Sin merge ni push.
- **Versión:** `core/package.json` en 0.19.0, sin publicar. 0.18.0 sigue siendo la última del registro (shasum `04321796…`).
- **Changes archivados:**
  - `2026-12-04-harden-harness-orchestration` (161/161);
  - `2026-12-05-named-hermes-profiles` (21/21). Deltas aplicados: `dev-cli`, `hermes-advisor` y `hermes-control` actualizados; `host-profiles` creada. +25 requisitos añadidos y ~4 modificados.
- **Changes activos:**
  - `pty-prompt-robustness`, 3/3, sin archivar. Arregla la carrera del prompt en la sonda pty; queda a la espera de tu revisión.
  - `harden-deferred`, 0/15, no se tocó. Espera los accesos (GitLab de prueba, Hermes desechable) y las decisiones de su design.md.

## Suite (por lotes: no es una ejecución única de `npm test`)

- Ejecución única descartada: en segundo plano la detuvo Claude Code por memoria crítica, y en primer plano supera el límite de 10 minutos.
- Comando: `vitest run --maxWorkers=1 --shard=i/11`, i = 1…11, tras todos los cambios. Resultado:
  - **91 archivos:** 90 aprobados, 1 omitido, 0 fallidos.
  - **1389 pruebas:** 1380 aprobadas, 0 fallidas, 9 omitidas.
  - Suma de duraciones: 2251,26 s.
- `idea-input-pty.test.ts` corrió en el lote 4: 9 aprobadas, con los cuatro casos del nivel 3 en verde.
- typecheck, build, `manifest:build` y `manifest:check` salen 0.
- `openspec validate --all --strict`: 14 aprobados y 6 fallidos. Los 6 fallan solo por los 18 avisos heredados de «Requirement text is very long», sin ningún ERROR.
- CI: verde para `3680d80` (run 45745788318). No cubre el árbol sin commit.

## Paquete 0.19.0 (`npm pack --dry-run`, dos veces iguales)

| | entradas | tamaño | desempaquetado | shasum |
|---|---|---|---|---|
| 0.18.0 (registro) | 2092 | 4.821.154 | 13.593.120 | `04321796019d5f47ca7ddab78a821af4fb447799` |
| 0.19.0 (árbol) | 2104 | 4.844.194 | 13.670.861 | `e7600d02cddc2f758973c011fa16f593db2112d5` |

## Deudas declaradas

1. **Gateway compartido sin verificar** (design de named › ASSUMPTION: shared gateway). El resumen dice «advisor: inscrito (sin verificar el gateway)», línea que fija `advisor-enroll.test.ts`.
2. **Sin verificar:** las reglas de nombres de Hermes, la unicidad de jobs y `cron remove`. Se aplica el fallback de `findings.md` › 1.1.
3. **Causa de 1 y 2:** el binario de Hermes sale 1 en un `HERMES_HOME` vacío (`no dependency environment is committed for this install; run hermes pm repair`), y `pm repair` no se ejecuta sin la persona.
4. **`harden-deferred`:** 0/15.
5. **Commit, push, CI, archivo de `pty-prompt-robustness` y publicación:** los hace la persona.
