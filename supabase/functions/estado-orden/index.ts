/* estado-orden — el camino que confirma y emite.
   Tres caminos llegan a emitir (este, el callback de la pasarela y el
   barrido) y ninguno confía en el otro. Este NUNCA cree lo que le manden:
   le pregunta a la pasarela y compara el monto contra ordenes.total antes de
   emitir. emitir_orden() es idempotente, así que repetirlo no duplica nada. */
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

// service_role: estas funciones SON el guardián. La anon key no escribe nunca.
const SB  = Deno.env.get("SUPABASE_URL")!;
const KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const H = { apikey: KEY, Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" };

async function rest(ruta: string, init: RequestInit = {}) {
  const r = await fetch(`${SB}/rest/v1/${ruta}`, { ...init, headers: { ...H, ...(init.headers ?? {}) } });
  const t = await r.text();
  const j = t ? JSON.parse(t) : null;
  if (!r.ok) throw new Error(j?.message ?? j?.hint ?? t);
  return j;
}
const uno = async (ruta: string) => (await rest(ruta))?.[0] ?? null;
const rpc = (fn: string, args: Record<string, unknown>) =>
  rest(`rpc/${fn}`, { method: "POST", body: JSON.stringify(args) });

// Normalizado (recortado, minúsculas) para que "V2PRO" o " simulada " no
// caigan por afuera de las dos comparaciones exactas de abajo. Si no viene
// una de las dos, la función se niega a operar en vez de asumir cuál es:
// el default anterior (?? "simulada") era fail-open — sin la variable
// puesta, cualquiera se llevaba QR válidos sin pagar nada.
const PASARELA = (Deno.env.get("PASARELA") ?? "").trim().toLowerCase();
const V2PRO    = Deno.env.get("V2PRO_URL") ?? "https://pay.scrum-technology.com/api/v2pro";

/* Las respuestas de la pasarela que dicen "no se pagó" con certeza: con 20
   minutos desde el cobro alcanzan para soltar el cupo (0119; el porqué está
   en barrer-pagos, que usa la misma lista). Error, corte o un estado que no
   esté acá: no se suelta nada. */
const NO_PAGADO = new Set(["pendiente", "expirado", "rechazado", "rechazada"]);

/* Le pregunta a la pasarela, no al navegador. Devuelve el monto cobrado para
   que emitir_orden() lo compare: emitir por un monto distinto al cobrado no
   se deshace, porque la persona ya entró al evento. */
async function consultar(pago_ref: string): Promise<{ pagado: boolean; monto: number | null; estado: string }> {
  if (PASARELA !== "v2pro") return { pagado: true, monto: null, estado: "pagado" };
  /* El mismo Basic que exige solicitud_pago.php. Acá no está confirmado que
     haga falta —la consulta ya manda usuario y pass en el cuerpo— pero si
     hiciera falta, el fallo sería del peor tipo posible: la pasarela cobra,
     la consulta vuelve vacía, y el comprador pagó y nunca recibe la entrada.
     Un header de más no rompe un pedido que ya funciona. */
  const usuario = Deno.env.get("V2PRO_USUARIO") ?? "";
  const pass    = Deno.env.get("V2PRO_PASS") ?? "";
  /* El nombre del parámetro es `id_transaccion` y el valor es el id que
     devolvió la pasarela, no el de la orden. Con cualquier otro nombre
     —`codigo`, `codigoTransaccion`, `transaccion`— contesta
     {"error":"1009","Descripcion":"Faltandatos"}: el mismo 1009 del campo
     `correo` en solicitud_pago. Y con `id_transaccion` pero pasándole el
     uuid de la orden contesta "Error al crear la llave", que es otra cosa
     y también falla. Se averiguó probando contra el comercio real. */
  /* Con tope de 8 s, por debajo de los 20 s con los que la página de la
     orden corta y vuelve a preguntar. Sin él, cada consulta cortada del
     lado del navegador seguía viva acá con su conexión a la pasarela, y la
     pasarela ya se quedó sin conexiones dos veces (01/10 y 08/10). Cortada
     cuenta como "todavía no": la próxima consulta, o el barrido, la mira. */
  let r: Response;
  try {
    r = await fetch(`${V2PRO}/consulta_transaccion_v2.php`, {
      method: "POST",
      signal: AbortSignal.timeout(8000),
      headers: {
        "Content-Type": "application/json",
        ...(usuario && pass ? { "Authorization": "Basic " + btoa(`${usuario}:${pass}`) } : {}),
      },
      body: JSON.stringify({
        id_comercio: Deno.env.get("V2PRO_LLAVE"),
        id_transaccion: pago_ref,
      }),
    });
  } catch (err) {
    console.error(`consulta a la pasarela sin respuesta (${pago_ref.slice(0, 40)}…): ${err}`);
    return { pagado: false, monto: null, estado: "" };
  }
  const crudo = await r.text();
  const j = (() => { try { return JSON.parse(crudo); } catch { return {}; } })();

  /* La respuesta viene {error, id_transaccion, datos:{…}} y el estado está
     adentro de `datos`, en `estado`. Los nombres con prefijo `so_` eran de
     otra versión de la API y nunca existieron acá: por eso la consulta
     devolvía siempre "no pagado" aunque el cobro hubiera entrado, que es
     el peor silencio posible — la plata adentro y la entrada sin emitir. */
  const d = j?.datos;
  const fila = Array.isArray(d) ? (d[0] ?? {}) : (d ?? (Array.isArray(j) ? j[0] : j) ?? {});
  const estado = String(fila.estado ?? fila.so_estado ?? "").trim().toLowerCase();
  const montoCrudo = fila.monto ?? fila.so_monto;

  if (String(j?.error ?? "0") !== "0") {
    console.error(`v2pro consulta rechazada: ${crudo.slice(0, 300)}`);
    return { pagado: false, monto: null, estado: "" };
  }
  /* El estado va tal cual (en minúsculas) para decidir si se suelta el
     cupo (0119). Un error o un corte vuelven con estado vacío y no sueltan
     nada. */
  return {
    pagado: ["pagado", "aprobado", "completado", "1"].includes(estado),
    monto: montoCrudo != null && montoCrudo !== "" ? Number(montoCrudo) : null,
    estado,
  };
}

/* Dispara el correo sin bloquear la respuesta. Si el runtime ofrece
   waitUntil lo usa; si no, la deja correr suelta. En los dos casos el
   comprador ya vio sus entradas en pantalla: el correo es el respaldo,
   no el camino principal. */
function avisarPorCorreo(orden: string) {
  const tarea = fetch(`${SB}/functions/v1/enviar-entradas`, {
    method: "POST", headers: H, body: JSON.stringify({ orden }),
  }).then(async (r) => {
    if (!r.ok) console.error(`enviar-entradas devolvió ${r.status} para ${orden}`);
  }).catch((e) => console.error(`enviar-entradas falló para ${orden}: ${e}`));

  const rt = (globalThis as any).EdgeRuntime;
  if (rt && typeof rt.waitUntil === "function") rt.waitUntil(tarea);
}

/* Fechas de Bowie y BurTown (espejo de Plataforma Puerta, 0103): allá las
   escanean con el escáner de Puerta, así que la entrada recién emitida
   tiene que existir en la base de Puerta antes de que la persona llegue a
   la fila. El cron la manda al minuto; esto la manda en segundos. Primero
   se mira si quedó algo en la cola —una consulta barata— para no despertar
   a puerta-sync por cada compra de los otros clientes. Igual que el correo:
   nunca demora la respuesta ni rompe una venta cobrada; si falla, el cron
   la levanta. */
function avisarPuerta() {
  const clave = Deno.env.get("BARRIDO_CLAVE") ?? "";
  if (!clave) return;
  const tarea = (async () => {
    const hay = await rest("puerta_envio?select=id&tipo=eq.entrada&estado=eq.pendiente&limit=1");
    if (!hay?.length) return;
    const r = await fetch(`${SB}/functions/v1/puerta-sync`, {
      method: "POST", headers: { ...H, "x-barrido": clave },
      body: JSON.stringify({ solo: "envios" }), signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) console.error(`puerta-sync devolvió ${r.status} tras emitir`);
  })().catch((e) => console.error(`aviso a puerta-sync falló: ${e}`));

  const rt = (globalThis as any).EdgeRuntime;
  if (rt && typeof rt.waitUntil === "function") rt.waitUntil(tarea);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ ok: false, motivo: "Usá POST." }, 405);
  try {
    if (PASARELA !== "simulada" && PASARELA !== "v2pro") {
      console.error(`PASARELA mal configurada: "${Deno.env.get("PASARELA") ?? ""}"`);
      return json({ ok: false, motivo: "La pasarela no está configurada correctamente. Avisale al organizador." }, 500);
    }
    const { orden, no_soltar } = await req.json();
    if (!orden) return json({ ok: false, motivo: "Falta la orden." }, 400);

    const o = await uno(`ordenes?id=eq.${orden}&select=id,estado,total,pago_ref,comprador_nombre`);
    if (!o) return json({ ok: false, motivo: "Esa orden no existe." }, 404);

    /* También las vencidas con cobro: desde 0119 una orden queda 'vencida'
       cuando se suelta su cupo, y si después igual entra el pago (el BCP
       avisó tarde) tiene que emitirse en cuanto alguien pregunte, no cuando
       el barrido la saque en su muestra. emitir_orden emite una vencida
       directo. */
    if ((o.estado === "pendiente" || o.estado === "vencida") && o.pago_ref) {
      const { pagado, monto, estado } = await consultar(o.pago_ref);
      if (!pagado && o.estado === "pendiente" && !no_soltar && NO_PAGADO.has(estado)) {
        /* 0119: la orden retiene el cupo hasta que se confirme que el cobro
           no se pagó. soltar_cobro mira además que hayan pasado 20 minutos
           desde que se abrió el cobro y, si no, no hace nada. Un fallo acá
           no cambia la respuesta: el barrido lo vuelve a intentar al
           minuto. aviso-pasarela pide no_soltar: la pasarela avisa ANTES de
           marcar el cobro pagado, y ese "pendiente" es justo el que no hay
           que creer. */
        await rpc("soltar_cobro", { p_orden: o.id })
          .catch((e) => console.error(`soltar_cobro falló para ${o.id}: ${e}`));
      }
      if (pagado) {
        const r = await rpc("emitir_orden",
          { p_orden: o.id, p_monto_cobrado: monto, p_pago_ref: o.pago_ref });
        if (r && r.ok === false && r.motivo === "MONTO") {
          return json({ ok: false, estado: "revision_manual",
            motivo: "El monto cobrado no coincide con la compra. Lo estamos revisando." }, 409);
        }
        if (r && r.ok === false && r.motivo === "VENCIDA") {
          return json({ ok: false, estado: "vencida",
            motivo: "Se venció tu reserva antes de confirmarse el pago. Volvé a elegir." }, 409);
        }
        /* 0108: una mesa por carnet. Esta reserva venció, se pagó tarde y
           mientras tanto el mismo carnet ya pagó otra mesa: no se emite,
           queda en revisión con la plata anotada y la ve el organizador. */
        if (r && r.ok === false && r.motivo === "MESA_DUPLICADA") {
          return json({ ok: false, estado: "revision_manual", codigo: "MESA_DUPLICADA",
            motivo: "Ese carnet ya tiene otra mesa pagada en este evento. Este pago queda en " +
                    "revisión: el organizador se va a comunicar con vos." }, 409);
        }
        // Recién emitida: mandar el correo. Nunca esperar a que salga ni
        // dejar que su fallo tumbe una venta ya cobrada.
        if (r && r.ok === true && r.repetida === false) {
          avisarPorCorreo(o.id);
          avisarPuerta();
        }
      }
    }

    const f = await uno(`ordenes?id=eq.${orden}&select=estado`);
    if (f?.estado !== "pagada") return json({ ok: true, estado: f?.estado ?? "pendiente" });

    const [ent, mesa] = await Promise.all([
      rest(`entradas?orden_id=eq.${orden}&select=code,precio,tipo_entrada(nombre,categoria),mesas(etiqueta,categoria)&order=created_at`),
      // El recibo de la mesa (0108), o null. Si falla, sale lo de siempre.
      rpc("recibo_mesa_orden", { p_orden: orden }).catch(() => null),
    ]);
    // simulada=true deja explícito en la respuesta (y logueado abajo) que esta
    // confirmación no pasó por un cobro real, para que nunca se confunda con
    // uno. No se puede confiar en que el frontend lo muestre: por eso también
    // queda en el log de la función.
    const simulada = PASARELA !== "v2pro";
    if (simulada) console.log(`confirmación simulada (no se cobró nada): orden=${orden}`);
    return json({
      ok: true, estado: "pagada", simulada,
      entradas: (ent ?? []).map((e: any) => ({
        code: e.code, precio: Number(e.precio), cliente: o.comprador_nombre,
        etiqueta: e.tipo_entrada?.categoria === "mesa" ? `Entrada · ${e.tipo_entrada.nombre}`
          : e.tipo_entrada?.nombre
            ?? ((e.mesas?.categoria === "lounge" ? "Lounge " : "Mesa ") + (e.mesas?.etiqueta ?? "")),
        mesa: e.tipo_entrada?.categoria === "mesa" ? e.tipo_entrada.nombre : null,
      })),
      mesa: mesa ?? null,
    });
  } catch (err) {
    return json({ ok: false, motivo: String((err as Error).message ?? err) }, 500);
  }
});
