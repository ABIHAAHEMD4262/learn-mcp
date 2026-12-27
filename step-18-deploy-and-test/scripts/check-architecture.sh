#!/usr/bin/env bash
# Step 17, prompt 6: checks the rules in ARCHITECTURE.md that a text search can check.
#
#   bash scripts/check-architecture.sh
#
# It prints the rule, the file and the line of every break, and fails. It also fails when a folder or an
# allowed file is missing, or when a search itself goes wrong: a check that searched nothing must never pass.
#
# WHAT IT CANNOT CATCH. It reads text, it doesn't understand code:
# - a name built in pieces ("p" + "g"), or a binding reached by another name (const e = env; e["CONFIG"]);
# - a file that imports an allowed file, and passes the connection or the key on from there;
# - wrong logic inside an allowed file, such as setting the wrong company;
# - a query that is in the right place but forgets the company (row-level security and the tests in
#   test/tenancy/ are there for that);
# - packages in node_modules, and SQL in db/migrations/.
# It can also be too strict: it reads comments too, so a comment that looks like the thing is a break.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 2

broken=0

fail() {
  echo "FAIL  $1"
  broken=1
}

# rule <name> <what may not appear> <where to search> [files where it is allowed...]
rule() {
  local name=$1 pattern=$2 where=$3
  shift 3
  if [ ! -e "$where" ] || { [ -d "$where" ] && [ -z "$(find "$where" -name '*.ts' -print -quit)" ]; }; then
    fail "$name: $where is missing or has no TypeScript files, so nothing was checked"
    return
  fi
  local allowed
  for allowed in "$@"; do
    [ -e "$allowed" ] || { fail "$name: the allowed place $allowed does not exist any more"; return; }
  done

  local found status
  found=$(grep -rnE --include='*.ts' -e "$pattern" "$where")
  status=$?
  # grep says 0 when it found something, 1 when it found nothing, and more than 1 when it went wrong.
  if [ "$status" -gt 1 ]; then
    fail "$name: the search itself failed (grep said $status)"
    return
  fi

  local line file ok bad=0
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    file=${line%%:*}
    ok=0
    for allowed in "$@"; do
      if [ "$file" = "$allowed" ] || [[ "$file" == "$allowed"/* ]]; then ok=1; fi
    done
    if [ "$ok" = 0 ]; then
      fail "$name"
      echo "      $line"
      bad=1
    fi
  done <<< "$found"
  if [ "$bad" = 0 ]; then echo "ok    $name"; fi
}

rule "1. Only the database module imports a database driver" \
  "[\"'](pg|@neondatabase/serverless)(/[^\"']*)?[\"']" src src/db/database.ts

rule "2. Only the database module opens a transaction or sets the company" \
  "set_config\(|SET LOCAL|[\"'\`](BEGIN|COMMIT|ROLLBACK)" src src/db/database.ts

rule "3. Only the tenant router knows the databases' connection bindings" \
  "env\.HYPERDRIVE" src src/tenant/router.ts

rule "4. Company names for KV keys and Durable Objects are built only by the tenant helpers" \
  "^[^/]*[\"'\`]org:" src src/tenant/names.ts

rule "5. Only the state module opens a Durable Object" \
  "env\.(USER_STATE|COMPANY_EVENTS)|idFromName|idFromString|getByName|newUniqueId" src src/state/index.ts

rule "6. Only the settings and embedding modules use KV" \
  "env\.(CONFIG|EMBEDDINGS)" src src/company/settings.ts src/search/embed.ts

rule "7. Each secret is read in one place: the sign-in secret" \
  "BETTER_AUTH_SECRET" src src/auth/auth.ts

rule "8. Each secret is read in one place: the confirmation key" \
  "CONFIRMATION_KEY" src src/confirm/index.ts

rule "9. The sign-in database is used only by the auth and tenant folders" \
  "env\.AUTH_DB" src src/auth src/tenant

rule "10. No tool takes a company or user ID as input" \
  "^[[:space:]]*(org|company|organi[sz]ation|tenant|user|member)_?[iI][dD][[:space:]]*:[[:space:]]*z\b" src/tools

for folder in src/db src/tenant src/auth src/sales src/state; do
  rule "11. $folder never imports tools, widgets or the server" \
    "from [\"'][./]*/(tools|widgets|server)([/\"'])" "$folder"
done

if [ "$broken" != 0 ]; then
  echo
  echo "The architecture check failed. Fix the code, or ask the owner to change the rule in its own commit."
  exit 1
fi
echo
echo "Every rule holds."
