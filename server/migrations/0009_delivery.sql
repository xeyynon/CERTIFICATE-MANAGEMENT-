-- 0009 (lane 8, e-mail delivery): a SENDING state for deliveries.
-- The worker sets SENDING (and counts the attempt) in its own transaction before it hands the message to
-- SMTP, and records SENT/PENDING/FAILED after the answer. A retry that finds a row still SENDING knows the
-- previous attempt crashed somewhere between those two points, so the message may already be out.
ALTER TABLE deliveries DROP CONSTRAINT deliveries_status_check;
ALTER TABLE deliveries ADD CONSTRAINT deliveries_status_check CHECK (status IN ('PENDING', 'SENDING', 'SENT', 'FAILED'));
