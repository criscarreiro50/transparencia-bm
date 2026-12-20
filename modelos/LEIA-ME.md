# Manifesto de entrada

Planilha para registrar documentos oficiais baixados à mão. Copie
`manifesto-entrada.csv` para `entrada/MANIFESTO.csv` e preencha uma linha por
arquivo. A pasta `entrada/` não vai para o Git.

O arquivo usa ponto e vírgula como separador e abre direto no Excel.

| Coluna | O que colocar | Obrigatória |
|---|---|---|
| `arquivo` | Nome do arquivo dentro de `entrada/` | Sim |
| `link_oficial_do_arquivo` | Endereço direto do arquivo no site oficial. Deixe vazio se o site só gera link temporário | Não |
| `pagina_de_origem` | Endereço da página do site oficial onde o documento aparece | Sim |
| `data_do_download` | Data em que foi baixado, no formato AAAA-MM-DD | Sim |
| `quem_baixou` | Nome de quem baixou | Sim |
| `observacao` | Como foi obtido: item da lista, botão clicado, nome original do arquivo | Não |
| `contem_dados_pessoais` | `sim` ou `nao`. Na dúvida, `sim` | Sim |
| `titulo` | Título que aparece no Portal (ex.: "Boletim Oficial nº 1536, de 04/09/2026") | Sim |

Regras:

- Não altere o arquivo baixado. O código de conferência (SHA-256) é calculado
  na importação, não digitado.
- Documento marcado com dados pessoais vai para o armazenamento privado e
  continua disponível para download no Portal, fora dos buscadores.
- O script de importação ainda não existe. Por enquanto a planilha só registra
  a origem de cada documento.
