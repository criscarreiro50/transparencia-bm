-- ============================================================
-- Storage do Supabase: buckets de documentos (SQL escrito à mão)
--
-- "documentos":           leitura pública por link direto. Guarda cópias de
--                         documentos que já são públicos na fonte oficial.
-- "documentos-restritos": privado. Só o servidor acessa.
--
-- Nos dois: até 50 MB por arquivo e só PDF, CSV, XLS, XLSX, JSON e ZIP.
--
-- Nenhuma política é criada em storage.objects. Por isso anon e
-- authenticated não gravam, não apagam e não listam arquivos: só a
-- service_role (servidor e coletores) grava.
--
-- Pode rodar de novo sem duplicar (ON CONFLICT).
-- ============================================================
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES
  (
    'documentos',
    'documentos',
    true,
    52428800,
    ARRAY[
      'application/pdf',
      'text/csv',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/json',
      'application/zip'
    ]
  ),
  (
    'documentos-restritos',
    'documentos-restritos',
    false,
    52428800,
    ARRAY[
      'application/pdf',
      'text/csv',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/json',
      'application/zip'
    ]
  )
ON CONFLICT (id) DO UPDATE
SET
  public = EXCLUDED.public,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;
