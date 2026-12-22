# TAY'S STUDIO — Economía, tienda y perfiles (API 0.8)

Base: `/api/v1`. Auth: `Authorization: Bearer <sesión>`. Respuestas: `{data, requestId}` / `{error, message, requestId}`.

## Monedas
- `GET /economy/me` → saldo, racha, rango, equipado, logros.
- `POST /economy/checkin` → 1 vez al día (UTC). Recompensa `min(5 + racha*2, 30)`. 409 `already_claimed`.
- `POST /economy/earn {action, ref?}` (+ `Idempotency-Key`). Monedas por vez / tope diario: process 3/30, download 2/20, enhance 4/32, upload 3/15, read 1/20, watch 2/20, post 5/15, like_received 1/20, club_visit 1/5. Premium x2. Sobre el tope: `{granted:0, capped:true}`.
- `POST /economy/achievements/:key/claim` → una sola vez.
Rangos por monedas ganadas en total: Novato 0 · Aprendiz 100 · Creador 400 · Experto 1200 · Maestro 3000 · Leyenda 8000.

## Tienda e inventario
- `GET /shop/items?kind=frame|banner|font|commentbg|title|avatar&sort=popular|new|price&cursor=`
- `POST /shop/items/:id/buy` (+ `Idempotency-Key`) → 402 `insufficient_coins`, 409 `already_owned`. El creador recibe 10 % (no si se compra a sí mismo).
- `GET /inventory` · `POST /inventory/equip {kind, itemId|null}`
- `GET /cosmetics/:id/image` (público si está aprobado).

## Creadores (la comunidad)
- `POST /creator/cosmetics {kind, name, price 10..2000, imageBase64, mime}` → queda `pending`. Máx. 300 KB, png/webp/jpeg reales; 3 envíos/hora y 5 pendientes.
- `GET /creator/cosmetics` → mis creaciones, estado y ventas.
- Dueño: `GET /admin/cosmetics?status=pending`, `POST /admin/cosmetics/:id/review {approve, reason?, price?}`, `POST /admin/cosmetics` (oficiales), `POST /admin/economy/grant`.

## Perfiles
- `GET /profiles/me`, `POST /profiles/me {displayName}`, `GET /profiles/:userId` (público, solo nombre público, rango y cosméticos).

Almacenamiento: solo las imágenes de cosméticos aprobados/pendientes (≤300 KB c/u, en Postgres). Nada privado del usuario.
