# TGS Creative Ecosystem API v1 — estado en el servidor (0.7.0)

Autenticación: **cuentas de este backend en Railway** (`Authorization: Bearer <token de sesión>` de `/api/v1/auth/login`). No hay Supabase.
Éxito: `{"data": …, "requestId": "req_…"}` · Error: `{"error": "codigo", "message": "…", "requestId": "req_…"}`. Los POST marcados con 🔑 exigen `Idempotency-Key` (8–128 caracteres) y repiten la misma respuesta.

| Área | Ruta | Estado |
|---|---|---|
| Cloud Projects | `GET/POST /cloud/projects`, 🔑`POST /cloud/projects/:id/revisions` (409 `revision_conflict`), `POST …/restore`, `DELETE …/:id` | ✅ Solo manifiesto (≤256 KB, 20 revisiones). Gratis: `CLOUD_FREE_PROJECTS` (3); Premium: `CLOUD_PREMIUM_PROJECTS`. Borrado con retención `CLOUD_RETENTION_DAYS` (30). `restore` no trae archivos: falta almacenamiento |
| Render Queue | `GET /render/jobs`, `GET …/:id`, `POST …/:id/cancel` | ✅ |
| | 🔑`POST /render/jobs` | ⚠️ 501 hasta que haya workers: se activa con `RENDER_QUEUE_ENABLED=true` (hoy no hay nadie que ejecute los trabajos) |
| Catálogo | `GET /marketplace/assets`, `GET /marketplace/assets/:id` | ✅ solo publicados |
| Creator Assets | 🔑`POST /creator/assets`, `GET /creator/assets`, 🔑`POST /creator/assets/:id/submit` | ✅ borrador y validaciones. `submit` responde 409 `package_required` sin paquete: **falta almacenamiento de archivos** |
| Moderación | `POST /admin/marketplace/assets/:id/review` | ✅ solo owner (`OWNER_EMAIL`) |
| Checkout | 🔑`POST /marketplace/assets/:id/checkout` | ✅ gratis (concede). ⚠️ de pago: 501 (falta cuenta del proveedor, reparto 85/15, webhook y libro de pagos) |
| Pagos | `POST /webhooks/marketplace-payments`, `POST /creator/payout-account` | ⚠️ 501 |
| | `GET /creator/earnings`, `GET /creator/payouts` | ✅ forma del contrato, en cero (no hay ventas) |
| Community | `GET /community/feed`, `POST /community/posts`, `POST …/report`, `POST /community/users/:id/follow` (`{"following":false}` deja de seguir) | ✅ 3 reportes distintos retienen una publicación. `POST /admin/community/posts/:id/moderate` (owner) |
| Developer | `GET /developer/overview`, `POST /developer/extensions/validate` (solo análisis estático del manifiesto), 🔑`POST …/:id/publish` | ✅ publicar = pedir moderación; exige validación OK y paquete |
| | `GET …/:id/builds`, `POST /uploads/init` | ⚠️ 501 (sin workers de build ni almacenamiento) |

## Lo que falta para completar el contrato
1. **Almacenamiento de objetos** (por ejemplo un bucket de Railway/S3): subidas firmadas, paquetes de assets, archivos de proyectos en la nube.
2. **Workers de render** (CPU/GPU) y su cola.
3. **Pagos del marketplace**: cuenta del proveedor, comisión 8500/1500 bps sobre el subtotal sin impuestos, webhook con firma sobre el cuerpo crudo, libro append-only, reembolsos, pagos a creadores (KYC y países, comprobar Costa Rica).
Hasta entonces esas rutas responden 501 `feature_unavailable` y la app las muestra como no disponibles.
