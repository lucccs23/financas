set -euo pipefail
PROTEGIDOS='^(\.github/|\.claude/|e2e/|CLAUDE\.md$|REVIEW\.md$|AGENTS\.md$|docs/testes-removidos\.md$|docs/proteger-main\.md$|playwright\.config\.ts$|eslint\.config\.mjs$|tsconfig\.json$|scripts/(checar|regras-do-agente|hook-antes-do-comando)\.)'

gh api --paginate "repos/$REPO/pulls/$PR/files" \
  --jq '.[] | [.status, .filename, (.previous_filename // "")] | @tsv' > arquivos.tsv

problemas=""
while IFS=$'\t' read -r situacao nome anterior; do
  for caminho in "$nome" "$anterior"; do
    if [ -n "$caminho" ] && [[ "$caminho" =~ $PROTEGIDOS ]]; then
      problemas+="checagem alterada: $caminho"$'\n'
    fi
  done
  if [ "$situacao" = "removed" ] && [[ "$nome" =~ \.test\.[cm]?[jt]sx?$ ]]; then
    problemas+="teste removido: $nome"$'\n'
  fi
done < arquivos.tsv

scripts() {
  gh api -H "Accept: application/vnd.github.raw+json" \
    "repos/$REPO/contents/package.json?ref=$1" --jq '.scripts | tojson'
}
# Em variáveis: se a leitura falhar, o set -e reprova o PR.
scripts_base="$(scripts "$BASE")"
scripts_pr="$(scripts "$HEAD")"
if [ "$scripts_base" != "$scripts_pr" ]; then
  problemas+="scripts do package.json alterados"$'\n'
fi

if [ -n "$problemas" ]; then
  printf '%s' "$problemas" | sort -u
  echo "::error::Este PR mexe nas checagens. Só o dono do repositório pode aceitar."
  exit 1
fi
echo "Nenhuma checagem foi alterada."
