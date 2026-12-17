-- Adiciona coluna opcional de estilo tipográfico controlado (JSON validado via allowlist)
ALTER TABLE notes ADD COLUMN style_json TEXT DEFAULT NULL;
