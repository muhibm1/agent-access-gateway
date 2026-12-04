#!/usr/bin/env bash
# Runs once, the first time the gateway's database starts with an empty data folder (the official Postgres image
# runs every script in /docker-entrypoint-initdb.d). It makes the login the gateway and the approval page use:
#   aag_app      a role with no login; the migrations grant it only what the gateway needs (on audit_log: read
#                and add, never change or remove)
#   aag_gateway  a login that is a member of aag_app and nothing else
# The owner login (aag, made by the image from POSTGRES_USER) is used only to apply migrations.
#
# The password never reaches the server. It is read from a mounted file and turned into a SCRAM-SHA-256 verifier
# here, in this script, and only the verifier is sent: a statement carrying the password in clear could land in the
# server's log or in pg_stat_activity. The verifier goes to psql on its standard input, never on a command line.
# The image has no node, so this uses perl (in the image) to do what deploy/tools/scram-verifier.mjs does.
set -euo pipefail
pw_file="${AAG_APP_PASSWORD_FILE:-/run/secrets/aag/gateway-db-app-password}"
verifier="$(perl -e '
  use strict; use warnings;
  use Digest::SHA qw(hmac_sha256 sha256); use MIME::Base64 qw(encode_base64);
  local $/; my $pw = <STDIN>; $pw =~ s/\r?\n\z//;
  die "the password is empty\n" if $pw eq "";
  # Postgres normalises a password with SASLprep first; for printable ASCII that changes nothing.
  die "the password must be printable ASCII\n" if $pw =~ /[^\x20-\x7e]/;
  open(my $r, "<:raw", "/dev/urandom") or die "no /dev/urandom\n";
  read($r, my $salt, 16) == 16 or die "short read\n";
  my $iterations = 4096;
  my $u = hmac_sha256($salt . pack("N", 1), $pw); my $salted = $u;
  for (2 .. $iterations) { $u = hmac_sha256($u, $pw); $salted ^= $u; }
  my $stored = sha256(hmac_sha256("Client Key", $salted));
  my $server = hmac_sha256("Server Key", $salted);
  print "SCRAM-SHA-256\$$iterations:" . encode_base64($salt, "") . "\$" . encode_base64($stored, "") . ":" . encode_base64($server, "");
' < "$pw_file")"
printf '%s\n' \
  "SELECT 'CREATE ROLE aag_app NOLOGIN' WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aag_app') \\gexec" \
  "CREATE ROLE aag_gateway LOGIN PASSWORD '$verifier' IN ROLE aag_app;" |
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB"
echo "made the aag_app role and the aag_gateway login"
