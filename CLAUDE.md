# TICKETAZO — cómo se trabaja acá

Ticketera multi-tenant boliviana, **en producción y vendiendo entradas reales**.
Antes de tocar algo, asumí que hay plata de verdad del otro lado.

- Sitio: https://ticketazo.com.bo · Panel: https://ticketazo.com.bo/admin
- Supabase `mjotxzcddhqqpuhkcetl` (sa-east-1), organización TICKETAZO
- Vercel: equipo `ticketazo`, proyecto `ticketera`, Root Directory `app`
- 51 migraciones · 13 Edge Functions · sin build, sin framework

## Las cuatro reglas que no se rompen

**1. `anon` no tiene un solo permiso.** No lee tablas, no escribe, no ejecuta
funciones. Todo lo del público pasa por una Edge Function con `service_role`.
Por eso la anon key puede vivir en `app/config.js`: sola no abre nada.

**2. Comprador y staff comparten el rol `authenticated`.** Toda función SQL
ejecutable por `authenticated` tiene que decidir por rol adentro
(`mi_organizador()`, `puede_editar()`, `es_portero()`, `auth.uid()`) o quedar
sólo para `service_role`. Un revisor encontró `emitir_orden` abierta: un
comprador podía emitirse entradas sin pagar. Después de cualquier migración que
cree funciones:

```sql
select * from chequeo_funciones_sin_guardia();  -- tiene que devolver vacío
```

**3. Las migraciones son la única fuente de verdad.** Nada de cambios a mano en
el panel de Supabase: ni tablas, ni funciones, ni crons. Si no está en
`supabase/migrations/`, no existe. Esto ya nos mordió — el cron `barrer_pagos`
vivió cuatro meses sólo en la base, y una reconstrucción desde el repo habría
quedado sin el trabajo que rescata al comprador que pagó y no volvió.

**4. Ningún secreto en el repo ni en una migración.** Los secrets de las
funciones van con `scripts/secretos.py` (toma un ARCHIVO, nunca el valor por
argumento: el argv es público en la máquina). Lo que una migración necesite leer
va en el vault: `select vault.create_secret('<valor>', '<nombre>')`.

## Cómo se despliega

**Front:** `git push origin main`. Vercel construye solo. Cada rama tiene su URL
de vista previa, así que probá ahí antes de mergear.

**Edge Functions:** no viajan con el push.

```bash
python3 scripts/desplegar-funciones.py evento crear-orden   # o sin argumentos, todas
```

**Migraciones:** una por una, en orden, y verificá el resultado.

```bash
python3 scripts/sql.py supabase/migrations/00XX_lo_que_sea.sql
```

`sql.py` toma un **archivo**, no una cadena. Para una consulta suelta, escribila
a un archivo temporal primero.

## Lo que necesitás para trabajar

Un PAT de Supabase **tuyo** (Account Settings → Access Tokens), sacado con la
cuenta que tenga acceso a la organización Ticketazo. Va en `~/.supabase_pat`, o
en un archivo `.pat` en la raíz del repo si tu máquina tiene más de una cuenta
de Supabase — ese archivo está ignorado por git y por el despliegue.

No uses el de otro. Un PAT actúa como la persona en TODOS sus proyectos, así
que compartirlo borra el rastro de quién hizo qué y obliga a rotarlo —
rompiéndole el acceso a todos— el día que alguien se va.

## Estilo

- **HTML, CSS y JS planos.** Sin build, sin framework, sin CDN salvo Google
  Fonts. Si te dan ganas de sumar una dependencia, casi siempre hay una forma
  más corta sin ella.
- **Los comentarios explican el POR QUÉ, no el qué**, en español rioplatense.
  Mirá cualquier migración: cuentan qué problema resuelven y qué pasaría si se
  hiciera de la forma obvia. Esa es la vara.
- **La copia de la interfaz es en voseo** ("Entrá", "Guardá", "Poné tu nombre").
- Cambiaste un `.js` o un `.css` de `app/`? Subí el `?v=` en el HTML que lo
  carga, o el navegador sirve el viejo.

## Trampas conocidas

- **El certificado de BCP vence cada año** (el próximo, ~septiembre de 2027) y
  tumba los cobros por QR de todos los comercios. Síntoma: imagen rota en el
  checkout y 403 en `qr_log`. Ver `beepay-certificado-bcp` en las notas.
- **Órdenes simuladas:** `pago_ref` que empieza con `SIM-` son de la pasarela en
  modo prueba. Cuentan en el bruto del evento pero no habilitan retiros.
- **Storage sirve `no-cache`** aunque el objeto tenga `max-age`. Revalida por
  etag, así que la mejora grande está igual.
- **La función `evento` manda `fecha` y `hora_inicio` crudos** además de
  `fecha_txt`. Usá los crudos; el texto no trae año.
- **La página del evento y la cartelera guardan unos segundos** (`evento` 5 s,
  `eventos` 10 s, en la memoria de cada instancia; 02/12). Un cambio del panel
  puede tardar eso en verse y no es un error; los errores no se guardan.
  `crear_orden` se rinde a los 3 s esperando el candado del cupo (0116) y el
  comprador ve MUCHA_DEMANDA: reintenta con la misma clave, sin reservar doble.
- **La reserva dura 10 minutos; con el cobro abierto, hasta que la pasarela
  confirme que murió** (0117, 0119). Cuando la orden recibe su `pago_ref`, un
  trigger anota `cobro_abierto_at` y corre `expira_at` a 60 minutos (tope
  duro). El cupo se suelta antes sólo con `soltar_cobro()`, que llaman
  `estado-orden` y el barrido cuando la pasarela contesta que no está pagado
  (pendiente, expirado, rechazado) y pasaron 20 minutos desde el cobro; la
  marca 'vencida' y libera la mesa. Si algo se cae, el cupo queda retenido en
  vez de venderse dos veces. Una 'vencida' con `pago_ref` todavía se emite si
  entra el pago. Va atado a la pasarela: el QR del comercio 1521 dura lo que
  el cobro (`config_comercio.vencimiento_min = 10`, `qr_sigue_vencimiento =
  1`, 03/12). Si se cambia el vencimiento, revisar los 20 minutos de
  `soltar_cobro`.
- **La pasarela avisa cada pago de 1521** (03/12): `notificaciones/1521.php`
  en v2pro llama a `aviso-pasarela` con el `id_transaccion` (= `pago_ref`). El
  aviso no trae nada creíble: la función busca la orden y le pregunta a
  `estado-orden` durante unos 2 minutos. Si no llega, queda el barrido, que
  mira primero las órdenes con el cobro abierto hace 20 min o más y las que
  soltaron el cupo hace 10 min o menos (0119), y mantiene el escalonado por
  edad (cada consulta le pega a `solicitudpagos` en v2pro). Log del lado de la pasarela:
  `[aviso 1521]` en `/var/log/php-fpm/www-error.log`.
- **Los pagos de 4.000 Bs o más** al organizador quedan en aprobación manual del
  lado del liquidador. No es un error.
- **El pago al organizador puede salir solo.** `pago_automatico` por
  organizador (arranca apagado), un cron cada 15 min llama a `liquidar` con la
  cabecera `x-auto`, y el mismo `enviar()` atiende al botón del panel y al
  reloj. Si tocás esa función, acordate de que del otro lado hay plata real:
  el 4xx marca rechazado y libera saldo, el 5xx deja el pago reservando.
- **La puerta guarda el padrón del evento en el teléfono** para poder trabajar
  sin señal, y los ingresos hechos a ciegas quedan en una cola hasta que haya
  conexión. Dos porteros sin señal pueden dejar pasar el mismo código: eso se
  detecta al subir (`sincronizar_puerta` devuelve los conflictos), no se
  previene. Si tocás `entradas.estado` a mano, acordate de que hay copias vivas
  en los teléfonos de la puerta.
- **Bowie y BurTown son espejo de Plataforma Puerta** (0103). Los eventos se
  crean solos desde Puerta con el MISMO uuid (el QR `EVT:<evento>:<code>` lo
  lee el escáner de Puerta), y cada entrada pagada viaja allá por la cola
  `puerta_envio` vía la función `puerta-sync` (cron cada minuto + aviso al
  emitir). Nombre, fecha, precios y fases no se editan acá: un trigger lo
  frena (`ESPEJO_PUERTA`). Nuestra puerta no controla esas fechas. Estado del
  espejo: `select ultima_corrida_at, ultima_corrida from puerta_config;` y las
  filas `rechazado` de `puerta_envio` son entradas pagadas que Puerta no
  aceptó: las mira una persona (para reenviar: `estado = 'pendiente',
  forzar_precio = true`). Una entrada que el filtro de Seguridad de Puerta
  deja marcada más de `filtro_espera` se anula ALLÁ primero y acá cuando
  Puerta confirma (sin devolución). Las funciones del sync prenden el
  permiso con `set_config(…, true)`: un `set ticketazo.… = 'on'` en el
  CREATE FUNCTION es de superusuario y la migración no aplica en Supabase.

## Antes de decir que algo anda

Probalo contra producción, no contra tu cabeza. Los invariantes corren solos y
no escriben nada:

```bash
python3 scripts/sql.py supabase/tests/invariantes.sql
python3 scripts/sql.py supabase/tests/policies.sql
```

Si creaste datos de prueba en la base, **borralos y decilo**. Nunca borres
órdenes pagadas ni entradas de nadie.

## Dónde está el resto

`docs/diseno.md` (decisiones de producto), `docs/diseno-vistas-internas.md`
(panel, relacionador, puerta), y el README para la estructura de carpetas.

## Mapa del código (graphify)

`graphify-out/graph.json` es el grafo del repo (no se versiona; se rehace solo
en cada commit y checkout, o con `graphify update .`). Antes de abrir archivos
para ubicar algo, preguntarle al grafo: `graphify query "…" --budget 1500`,
`graphify explain "nombre"`, `graphify path "A" "B"`. Devuelve archivo:línea;
recién ahí se lee el tramo que hace falta. Ojo: las migraciones redefinen
funciones; vale la versión con el número más alto.
