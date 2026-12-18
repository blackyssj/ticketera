-- 0120 — una fase puede tener cupo 0: "esta tanda no vende nada, mostrala
--         como Sold out".
--
-- Pedido de LÜMEN el 18/12 para Bad Santa. Cerraron la fase Grinch's por
-- fecha (hasta = 18/12 18:38) sin haber vendido ninguna, y la página la
-- mostraba "Cerrada". Querían que diga "Sold out", como las anteriores.
--
-- evento_publico() marca una fase 'agotada' cuando lo PAGADO llena el cupo
-- de todo lo suyo. Con cupo 0 eso se cumple sin ventas, y la fase sale
-- "Sold out" con el precio tachado. El check viejo (cupo > 0) no lo dejaba.
--
-- Cupo 0 se comporta como una tanda agotada en todos lados, sin tocar
-- funciones:
--   · fase_vigente(): pagadas < cupo nunca se cumple, no la elige.
--   · disponibilidad_tipo(): greatest(0 - emitidas - retenidas, 0) = 0.
--   · el panel compara cupo con != null, así que 0 se ve y se guarda como 0.
-- Ninguna función divide por el cupo.

alter table fase_precio drop constraint fase_precio_cupo_check;
alter table fase_precio add constraint fase_precio_cupo_check
  check (cupo is null or cupo >= 0);
