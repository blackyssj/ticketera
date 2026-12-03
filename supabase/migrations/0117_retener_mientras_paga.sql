-- 0117 — la orden que ya abrió el cobro guarda el cupo 4 minutos más.
--
-- La venta de más del 02/12 (Bad Santa: FLASH 51/50, PHASE 1 200/199) no
-- fue un error de cuenta. Fue un QR pagado con la reserva ya vencida: la
-- orden soltó el cupo a los 10 minutos, otro lo compró, y cuando el pago
-- del primero apareció (20 minutos y 2 horas y media después) se emitió
-- igual, porque 0101 rescata a propósito al que pagó tarde — quedarse con
-- la plata sin dar la entrada es peor que pasarse por una.
--
-- La cura va antes: que nadie pueda pagar con la reserva vencida.
--   1) La pasarela: desde el 03/12 el QR del comercio 1521 dura lo que el
--      cobro, 10 minutos (config_comercio, vencimiento_min = 10). Redondea
--      para abajo, así que en el camino normal el QR muere a los 9.
--   2) Esto: la pasarela tiene un piso de 5 minutos por QR. Si el comprador
--      RECARGA la página de pago cuando al cobro le quedan entre 2 y 5
--      minutos, le dan un QR nuevo de 5 que vive hasta 3 minutos más que
--      el cobro. Sin esto, la reserva (10 min) moría antes que ese QR.
--
-- Por eso, en el momento en que la orden recibe su pago_ref (iniciar-pago
-- acaba de crear el cobro), la reserva pasa a durar 14 minutos DESDE AHÍ:
-- 10 del cobro + 3 del peor QR + 1 para que el aviso del banco llegue.
-- Desde ahí y no desde la orden: si el primer intento de cobro falló y el
-- segundo salió al minuto 8, el QR vive hasta el 18 y la reserva tiene que
-- cubrirlo. greatest() para no acortar nunca una reserva.
--
-- Va en un trigger y no en iniciar-pago porque expira_at lo leen ocho
-- funciones (disponibilidad_tipo, crear_orden, tablero_mesas,
-- resumen_evento, liquidacion_evento, cerrar_evento, vencer_ordenes,
-- emitir_orden): corriendo la fecha, todas retienen el cupo sin tocar
-- ninguna. Y con el reloj de la base, el mismo que usan ellas.
--
-- Si se cambia el vencimiento de 1521 en la pasarela, este 14 se cambia
-- con él (vencimiento + 4).
--
-- Lo que cuesta: un carrito abandonado DESPUÉS de abrir el QR retiene 4
-- minutos más, y cuenta 4 minutos más en el tope de 5 órdenes por IP. El
-- que abandona antes de pagar sigue soltando a los 10.

create or replace function orden_retener_mientras_paga() returns trigger
  language plpgsql set search_path = public as $function$
begin
  new.expira_at := greatest(new.expira_at, now() + interval '14 minutes');
  return new;
end $function$;

-- Es de trigger: nadie la llama a mano. chequeo_funciones_sin_guardia()
-- exige que anon y authenticated no puedan ejecutarla.
revoke all on function orden_retener_mientras_paga() from public, anon, authenticated;

-- Solo la primera vez que aparece el pago_ref y solo con la reserva viva:
-- emitir_orden también escribe pago_ref (gratis, revisión manual), pero
-- ahí la orden ya no está pendiente y la reserva no importa.
drop trigger if exists orden_retener_mientras_paga on ordenes;
create trigger orden_retener_mientras_paga
  before update of pago_ref on ordenes
  for each row
  when (old.pago_ref is null and new.pago_ref is not null and new.estado = 'pendiente')
  execute function orden_retener_mientras_paga();
