-- PROPOSTA (19/12/2026, rodada 5) - NAO APLICADA.
--
-- PROBLEMA
--   A function scheduled-messages-dispatch reservava a mensagem programada marcando "sent" ANTES de
--   enviar. Se a funcao caisse entre a reserva e o envio, a mensagem ficava "Enviada" sem ter saido.
--
-- CORRECAO
--   Estado novo "sending" (reservada, ainda nao confirmada). A function ja esta preparada: enquanto
--   esta regra nao existir no banco, ela usa sozinha a reserva antiga, entao a ordem de publicacao
--   nao quebra nada.
--
-- Nao altera nenhuma linha (hoje: 15 mensagens, todas "sent").

ALTER TABLE public.scheduled_messages DROP CONSTRAINT IF EXISTS scheduled_messages_status_check;
ALTER TABLE public.scheduled_messages
  ADD CONSTRAINT scheduled_messages_status_check
  CHECK (status = ANY (ARRAY['pending'::text, 'sending'::text, 'sent'::text, 'failed'::text, 'cancelled'::text]));

-- Para desfazer (so se nao houver linha "sending"):
--   ALTER TABLE public.scheduled_messages DROP CONSTRAINT scheduled_messages_status_check;
--   ALTER TABLE public.scheduled_messages ADD CONSTRAINT scheduled_messages_status_check
--     CHECK (status = ANY (ARRAY['pending'::text, 'sent'::text, 'failed'::text, 'cancelled'::text]));
