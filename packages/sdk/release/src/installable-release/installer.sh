#!/bin/sh
# --- product (begin)
# Installs or updates Demo Tool for the current user:
#   curl -fsSL https://github.com/example/demo-tool/releases/latest/download/install.sh | sh
# DevKit writes this block from what the product says about itself; everything below is one text for every product.
tool='demo-tool'
label='Demo Tool'
repository='example/demo-tool'
tag_prefix=''
release_keys='MCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
systems='darwin-arm64 darwin-x64 linux-arm64 linux-x64'
for_system() { # name of a system
  case "$1" in
    darwin-*)
      command_name='demo-tool'
      program_file='demo-tool-{system}'
      entry=''
      settle='install --settle'
      settle_earlier=''
      leave_for_earlier=''
      earlier_link=''
      earlier_leads_to=''
      data=''
      pause=''
      resume=''
      setup='setup'
      ;;
    linux-*)
      command_name='demo-tool'
      program_file='demo-tool-{system}'
      entry=''
      settle='install --settle'
      settle_earlier=''
      leave_for_earlier=''
      earlier_link=''
      earlier_leads_to=''
      data=''
      pause=''
      resume=''
      setup='setup'
      ;;
  esac
}
release_address=${DEMO_TOOL_RELEASE:-}
# --- product (end)
#
# The command is ~/.local/bin/<command>. A release that is an archive keeps its files in
# ~/.local/share/<tool>/program/current. It never asks for administrator rights.
#
#   --version <X.Y.Z>   install exactly this version instead of the latest one
#   --from <folder>     take the release from a local folder: no network, the same checks
#   --pubkey <file>     check SHA256SUMS.sig with this Ed25519 public key (PEM) instead of the keys above
#   --json              print one line of JSON as the last line; everything else goes to stderr
#   --previous          return to the version before this one, without a network; once more goes forward again
#   --no-install-bun    accepted for callers that install several tools
#
# A copy of this script stays in ~/.local/share/<tool>/program/install.sh, for --previous. That folder holds
# everything the installer keeps, and nothing of the product: whoever removes the product removes it.
# With --from or --json it asks nothing. The same version downloads no program and an older one is refused.
# The command then brings its service and its app to its own version, or the previous version returns with its data.
# The last line on stderr gives the reason of a failure. Exit codes: 0 done, 1 error, 2 refused by a rule,
# 3 the release did not arrive or does not match its checksums or signature.
set -eu

say() { printf '%s\n' "$1" >&3; }

fail() { # exit code, reason
  printf '\n  %s\n' "$2" >&2
  exit "$1"
}

supported() { # name of a system
  case " $systems " in *" $1 "*) return 0 ;; *) return 1 ;; esac
}

# Sets `system`. A refusal inside $(…) would end only that shell, so the answer is a variable.
detect_system() {
  processor=$(uname -m)
  os=$(uname -s)
  case "$os" in
    Darwin)
      system=darwin
      # A terminal under Rosetta reports an Intel processor.
      if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = 1 ]; then processor=arm64; fi ;;
    Linux)
      system=linux ;;
    *) system=$os ;;
  esac
  case "$processor" in
    arm64 | aarch64) system="$system-arm64" ;;
    x86_64 | amd64) system="$system-x64" ;;
    *) system="$system-$processor" ;;
  esac
  supported "$system" || fail 2 "$label has no build for $system. It has builds for: $systems."
  for_system "$system"
  case "$system" in linux-*)
    if [ -f /etc/alpine-release ] || { command -v ldd >/dev/null && ldd --version 2>&1 | grep -qi musl; }; then
      fail 2 "$label needs a Linux system with glibc, such as Debian, Ubuntu or Fedora."
    fi ;;
  esac
}

# The name of the file a system has in a release. Runs inside $(…), so what it sets for another
# system does not stay.
program_for() { # name of a system
  for_system "$1"
  pf_name=$program_file
  case "$pf_name" in *'{system}'*) pf_name="${pf_name%%\{system\}*}$1${pf_name#*\{system\}}" ;; esac
  case "$pf_name" in *'{version}'*) pf_name="${pf_name%%\{version\}*}$version${pf_name#*\{version\}}" ;; esac
  printf '%s' "$pf_name"
}

checksum() {
  if command -v sha256sum >/dev/null; then
    sum_line=$(sha256sum "$1")
  else
    sum_line=$(shasum -a 256 "$1")
  fi
  printf '%s\n' "${sum_line%% *}"
}

obtain() { # name of a release file, --progress-bar
  file=$1
  shift
  if [ -n "$from" ]; then
    cp "$from/$file" "$work/$file" 2>/dev/null || fail 3 "The folder $from has no readable $file. Nothing was installed."
    return
  fi
  if [ -z "$with_account" ]; then
    if ask_web "$release/$file" "$work/$file" "$@"; then return; fi
    turn_to_account "$file" || fail 3 "The download failed: $release/$file. Check the connection and run the same command again."
    [ -n "$tag" ] || tag=$(account release view --repo "$repository" --json tagName --jq .tagName) || no_access "$file"
  fi
  account release download "$tag" --repo "$repository" --pattern "$file" --clobber --output "$work/$file" || no_access "$file"
}

# Sets `status` to the code of the answer, 000 without one. The answer is judged by it as well: the curl 8.14.1 of
# macOS 27.3 with --retry ends with 0 after a refusal, and leaves no file.
ask_web() { # address, where the answer goes, --progress-bar
  address=$1
  answer=$2
  shift 2
  : >"$work/trouble"
  # A refusal may still be answered with the account, so what curl says of it waits in a file.
  [ $# -gt 0 ] || set -- --silent --show-error --stderr "$work/trouble"
  status=$(curl --fail --location --proto "$protocols" --retry 3 --connect-timeout 20 --write-out '%{http_code}' "$@" --output "$answer" "$address") || return
  case "$status" in 2??) ;; *) return 22 ;; esac
}

# GitHub hides a private repository from whoever does not say who they are. `gh` knows that, once the person
# has signed in with it. It proves nothing: the signature and the checksums are asked as before.
turn_to_account() { # name of a release file, when one was asked for
  if [ -z "$release_address" ]; then
    case "$status" in 401 | 403 | 404 | 429)
      (with_tools command -v gh) >/dev/null || no_access "$@"
      with_account=yes
      return ;;
    esac
  fi
  cat "$work/trouble" >&2
  return 1
}

# A window, a service or ssh starts this script with the folders of the system alone, and neither `gh` nor Bun is in
# them. The folders people have them in come last, so nothing here takes the place of a program of the system. Only
# `gh` gets them, and a command that cannot start without them (`ask_command`): every other one sees the PATH of
# the person. It runs in a shell of its own, inside ( … ).
with_tools() { # a command
  PATH="${PATH:-/usr/bin:/bin}:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin"
  export PATH
  "$@"
}

account() { # arguments of gh
  # Under `curl … | sh` the input is this script, and gh must not read it.
  (GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1 NO_COLOR=1 with_tools gh "$@") </dev/null 2>"$work/trouble"
}

# Whether GitHub shows the release itself, whatever files it has.
release_is_there() {
  page="repos/$repository/releases/${tag:+tags/}${tag:-latest}"
  if [ -n "$with_account" ]; then account api "$page" >"$work/release"; else ask_web "https://api.github.com/$page" "$work/release"; fi
}

# GitHub answers the same for a release that is absent, hidden or without the file, so the release itself is asked.
no_access() { # name of a release file, when one was asked for
  cat "$work/trouble" >&2
  if [ $# -gt 0 ] && release_is_there; then
    tr -d ' \n' <"$work/release" | grep -qF "\"name\":\"$1\"" ||
      fail 3 "$repository has the release${tag:+ $tag}, but without $1, so this installer cannot install it. Nothing was installed."
    fail 3 "The download failed: $1 of $repository${tag:+ $tag}. Check the connection and run the same command again."
  fi
  fail 3 "$repository has no such release, or it is private and this computer may not read it. Sign in and run the same command again: gh auth login"
}

# Sets `release`, the address of the files, and `tag` where it is known before they are asked for.
find_release() {
  release=$release_address
  [ -z "$release" ] || return 0
  release="https://github.com/$repository/releases"
  if [ -n "$wanted" ]; then
    tag="${tag_prefix:-v}$wanted"
  elif [ -n "$tag_prefix" ]; then
    find_newest_tag
  else
    release="$release/latest/download"
    return
  fi
  release="$release/download/$tag"
}

# The latest release of a repository with several products may be another one, so the newest version of this
# product is found among its tags. A trial version is no newest one.
find_newest_tag() {
  refs="repos/$repository/git/matching-refs/tags/$tag_prefix"
  if ! ask_web "https://api.github.com/$refs" "$work/refs"; then
    turn_to_account || fail 3 "The versions of $label could not be read from GitHub. Check the connection and run the same command again."
    account api "$refs" >"$work/refs" || no_access
  fi
  versions=$(grep -o "\"refs/tags/${tag_prefix}[0-9.]*\"" "$work/refs" | sed "s|^\"refs/tags/$tag_prefix||; s|\"\$||" |
    grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' | sort -t . -k 1,1nr -k 2,2nr -k 3,3nr | head -n 5)
  for newest in $versions; do
    tag="$tag_prefix$newest"
    if has_release; then return; fi
  done
  fail 3 "$repository has no release of $label yet."
}

# A publication pushes its tag first and opens the release at the end, so the newest tag may have none yet.
# Only that sends the search to the tag before it. Any other trouble is left to `obtain`, which names it, and so is
# a release without the file. The web is asked first with an account too: `gh` says of a lost connection the same
# as of an absent release.
has_release() {
  if ask_web "$release/download/$tag/SHA256SUMS" "$work/SHA256SUMS"; then return; fi
  [ "$status" = 404 ] || return 0
  release_is_there || { [ -z "$with_account" ] && [ "$status" != 404 ]; }
}

verify() { # name of a release file, where it is
  expected=''
  while read -r sum entry_name || [ -n "$entry_name" ]; do
    entry_name=${entry_name#\*}
    if [ "$entry_name" = "$1" ]; then expected=$sum; break; fi
  done <"$work/SHA256SUMS"
  [ -n "$expected" ] || fail 3 "SHA256SUMS does not list $1. Nothing was installed."
  [ "$(checksum "${2:-$work/$1}")" = "$expected" ] ||
    fail 3 "$1 does not match its checksum. Nothing was installed."
}

for_another_system() { # name of a release file
  for other in $systems; do
    [ "$other" != "$system" ] || continue
    if [ "$1" = "$(program_for "$other")" ]; then return 0; fi
  done
  return 1
}

# A folder is a whole release, so every file of it must be intact. Only the programs for other computers may
# be left out. A download takes only what it needs.
verify_folder() {
  set --
  while read -r _ file || [ -n "$file" ]; do
    file=${file#\*}
    if [ ! -e "$from/$file" ] && for_another_system "$file"; then continue; fi
    [ -r "$from/$file" ] || fail 3 "The folder $from has no readable $file. Nothing was installed."
    set -- "$@" "$from/$file"
  done <"$work/SHA256SUMS"
  [ $# -gt 0 ] || return 0
  if command -v sha256sum >/dev/null; then
    sha256sum "$@" >"$work/folder-sums" || fail 3 "Could not read release files in $from. Nothing was installed."
  else
    shasum -a 256 "$@" >"$work/folder-sums" || fail 3 "Could not read release files in $from. Nothing was installed."
  fi
  while read -r expected file || [ -n "$file" ]; do
    file=${file#\*}
    if [ ! -e "$from/$file" ] && for_another_system "$file"; then continue; fi
    read -r actual _ <&4 || actual=''
    [ "$actual" = "$expected" ] || fail 3 "$file does not match its checksum. Nothing was installed."
  done <"$work/SHA256SUMS" 4<"$work/folder-sums"
}

# macOS has LibreSSL, which cannot check Ed25519, but its Perl has all that the check needs.
signed_by_key() { # file with the public key, file with one signature
  if [ "${openssl_rawin:-yes}" = yes ]; then
    if openssl pkeyutl -verify -pubin -inkey "$1" -rawin -in "$work/SHA256SUMS" -sigfile "$2" >/dev/null 2>&1; then
      openssl_rawin=yes
      return 0
    fi
    if [ -z "${openssl_rawin:-}" ]; then
      if openssl pkeyutl -help 2>&1 | grep -q rawin; then openssl_rawin=yes; else openssl_rawin=no; fi
    fi
    if [ "$openssl_rawin" = yes ]; then return 1; fi
  fi
  perl -MMath::BigInt -MDigest::SHA -MMIME::Base64 -e 1 >/dev/null 2>&1 ||
    fail 3 "The signature cannot be checked: this computer has neither OpenSSL 3 nor a complete Perl. Nothing was installed."
  perl - "$1" "$work/SHA256SUMS" "$2" <<'ED25519'
use strict;
use warnings;
use Digest::SHA qw(sha512);
use MIME::Base64 qw(decode_base64);
use Math::BigInt;

sub big { return Math::BigInt->new($_[0]) }
sub little { return Math::BigInt->from_hex(unpack('H*', scalar reverse $_[0])) }
sub slurp {
  open(my $fh, '<:raw', $_[0]) or exit 1;
  local $/;
  my $bytes = <$fh>;
  close $fh;
  return $bytes;
}

my $p = big(2)->bpow(255)->bsub(19);
my $L = big(2)->bpow(252)->badd(big('27742317777372353535851937790883648493'));
sub inverse { return $_[0]->copy->bmodpow($p - 2, $p) }
my $d = (big(-121665) * inverse(big(121666))) % $p;
my $I = big(2)->bmodpow(($p - 1) / 4, $p);

sub decode_point {
  my $y = little($_[0]);
  my $half = big(2)->bpow(255);
  my $sign = $y >= $half ? 1 : 0;
  $y -= $half if $sign;
  return undef if $y >= $p;
  my $u = ($y * $y - 1) % $p;
  my $v = ($d * $y * $y + 1) % $p;
  my $v3 = ($v * $v * $v) % $p;
  my $root = (($u * $v3 % $p) * $v3 * $v) % $p;
  my $x = ($u * $v3 * $root->bmodpow(($p - 5) / 8, $p)) % $p;
  my $check = ($v * $x * $x) % $p;
  if ($check == (-$u) % $p) { $x = ($x * $I) % $p }
  elsif ($check != $u) { return undef }
  return undef if $x == 0 && $sign;
  $x = $p - $x if ($x % 2) != $sign;
  return [$x, $y, big(1), ($x * $y) % $p];
}

sub add {
  my ($P, $Q) = @_;
  my $A = (($P->[1] - $P->[0]) * ($Q->[1] - $Q->[0])) % $p;
  my $B = (($P->[1] + $P->[0]) * ($Q->[1] + $Q->[0])) % $p;
  my $C = (2 * $P->[3] * $Q->[3] % $p) * $d % $p;
  my $D = (2 * $P->[2] * $Q->[2]) % $p;
  my ($E, $F, $G, $H) = ($B - $A, $D - $C, $D + $C, $B + $A);
  return [($E * $F) % $p, ($G * $H) % $p, ($F * $G) % $p, ($E * $H) % $p];
}

sub double {
  my ($P) = @_;
  my $A = ($P->[0] * $P->[0]) % $p;
  my $B = ($P->[1] * $P->[1]) % $p;
  my $C = (2 * $P->[2] * $P->[2]) % $p;
  my $H = $A + $B;
  my $s = $P->[0] + $P->[1];
  my $E = $H - ($s * $s) % $p;
  my $G = $A - $B;
  my $F = $C + $G;
  return [($E * $F) % $p, ($G * $H) % $p, ($F * $G) % $p, ($E * $H) % $p];
}

# s * P + t * Q in one pass over the bits of both.
sub mul_add {
  my ($s, $P, $t, $Q) = @_;
  my @s = split //, substr($s->copy->badd(big(2)->bpow(256))->as_bin, 3);
  my @t = split //, substr($t->copy->badd(big(2)->bpow(256))->as_bin, 3);
  my @table = (undef, $P, $Q, add($P, $Q));
  my $R = [big(0), big(1), big(1), big(0)];
  for my $i (0 .. $#s) {
    $R = double($R);
    my $take = $s[$i] + 2 * $t[$i];
    $R = add($R, $table[$take]) if $take;
  }
  return $R;
}

my $pem = join '', grep { !/^-----/ } split /\r?\n/, slurp($ARGV[0]);
my $der = decode_base64($pem);
exit 1 if length($der) != 44 || substr($der, 0, 12) ne pack('H*', '302a300506032b6570032100');
my $key = substr($der, 12);
my $message = slurp($ARGV[1]);
my $signature = slurp($ARGV[2]);
exit 1 if length($signature) != 64;
my $S = little(substr($signature, 32));
exit 1 if $S >= $L;
my $base = decode_point(scalar reverse pack('H*', ((4 * inverse(big(5))) % $p)->as_hex =~ s/^0x//r));
my $A = decode_point($key);
my $R = decode_point(substr($signature, 0, 32));
exit 1 if !$base || !$A || !$R;
my $h = little(sha512(substr($signature, 0, 32) . $key . $message)) % $L;
# S * B = R + h * A, read as S * B + h * (-A) = R.
my $negative = [($p - $A->[0]) % $p, $A->[1], $A->[2], ($p - $A->[3]) % $p];
my ($left, $right) = (mul_add($S, $base, $h, $negative), $R);
my $same_x = ($left->[0] * $right->[2] - $right->[0] * $left->[2]) % $p;
my $same_y = ($left->[1] * $right->[2] - $right->[1] * $left->[2]) % $p;
exit($same_x == 0 && $same_y == 0 ? 0 : 1);
ED25519
}

# A release has one signature of 64 bytes, or two while the key changes. One of them must match one of the keys.
verify_signature() {
  obtain SHA256SUMS.sig
  # shellcheck disable=SC2046 # wc -c outputs a single integer with optional leading spaces
  set -- $(wc -c <"$work/SHA256SUMS.sig")
  sig_size=${1:-0}
  case "$sig_size" in
    64 | 128) ;;
    *) fail 3 "SHA256SUMS.sig is not a signature that this installer can read. Nothing was installed." ;;
  esac
  for key in ${pubkey:+given} $([ -n "$pubkey" ] || printf '%s' "$release_keys"); do
    if [ -n "$pubkey" ]; then
      key_file=$pubkey
    else
      key_file="$work/key.pem"
      printf -- '-----BEGIN PUBLIC KEY-----\n%s\n-----END PUBLIC KEY-----\n' "$key" >"$key_file"
    fi
    if [ "$sig_size" = 64 ]; then
      if signed_by_key "$key_file" "$work/SHA256SUMS.sig"; then return 0; fi
    else
      for end in head tail; do
        "$end" -c 64 "$work/SHA256SUMS.sig" >"$work/signature"
        if signed_by_key "$key_file" "$work/signature"; then return 0; fi
      done
    fi
  done
  fail 3 "The signature of the release does not match the key. Nothing was installed."
}

# The seal writes every field of the top level on a line of its own, two spaces deep.
manifest_field() { # name of a field
  mf_prefix="  \"$1\": \""
  while IFS= read -r mf_line || [ -n "$mf_line" ]; do
    case "$mf_line" in
      "$mf_prefix"*\" | "$mf_prefix"*\",)
        mf_val=${mf_line#"$mf_prefix"}
        mf_val=${mf_val%,}
        mf_val=${mf_val%\"}
        case "$mf_val" in *\"*) ;; *) printf '%s\n' "$mf_val" ;; esac ;;
    esac
  done <"$work/manifest.json"
}

is_digits() {
  case "$1" in '' | *[!0-9]*) return 1 ;; *) return 0 ;; esac
}

is_ident() {
  case "$1" in '' | *[!0-9A-Za-z.-]*) return 1 ;; *) return 0 ;; esac
}

is_version() {
  iv_rest=$1
  case "$iv_rest" in *+*)
    iv_build=${iv_rest#*+}
    iv_rest=${iv_rest%%+*}
    is_ident "$iv_build" || return 1 ;;
  esac
  case "$iv_rest" in *-*)
    iv_pre=${iv_rest#*-}
    iv_rest=${iv_rest%%-*}
    is_ident "$iv_pre" || return 1 ;;
  esac
  iv_major=${iv_rest%%.*}
  iv_tail=${iv_rest#*.}
  [ "$iv_tail" != "$iv_rest" ] || return 1
  iv_minor=${iv_tail%%.*}
  iv_patch=${iv_tail#*.}
  [ "$iv_patch" != "$iv_tail" ] || return 1
  is_digits "$iv_major" && is_digits "$iv_minor" && is_digits "$iv_patch"
}

# Sets `answered` to the version in an answer of --version, and `named` when the answer is one of this product: the
# version alone, or after the name of the product, as in "demo-tool 1.2.3 (build 5)". Another program says another name.
read_answer() { # the answer
  answered='' named=''
  case "$1" in
    *"$tool "* | *"$command_name "*)
      ra_head=${1%% *}
      ra_tail=${1#* }
      case "$ra_tail" in *' '* | *'	'*) ;; *)
        if { [ "$ra_head" = "$tool" ] || [ "$ra_head" = "$command_name" ]; } && is_version "$ra_tail"; then
          answered=$ra_tail named=named
          return 0
        fi ;;
      esac ;;
    *' '* | *'	'*) ;;
    *)
      if is_version "$1"; then
        answered=$1 named=named
        return 0
      fi ;;
  esac
  answered=$(printf '%s\n' "$1" | awk -v tool="$tool" -v label="$label" -v command="$command_name" '
    function bare(text) { text = tolower(text); gsub(/[^a-z0-9]/, "", text); return text }
    NR == 1 {
      for (i = 1; i <= NF; i++) {
        if ($i ~ /^[0-9]+\.[0-9]+\.[0-9]+([-+]|$)/) { print $i, (i == 1 || own ? "named" : ""); exit }
        name = name bare($i)
        if (name == bare(tool) || name == bare(label) || name == bare(command)) own = 1
      }
    }')
  named=${answered#* }
  answered=${answered%% *}
  is_version "$answered" || answered='' named=''
}

# Whether a command belongs to the installation that the product describes in `earlier`: it leads into the folder of
# that installation, or it is a script with one command, `exec` of a program there. A file that only mentions the
# folder, or does more than that, is somebody's own.
is_earlier() { # a command
  [ -n "$earlier_link" ] || return 1
  place="${home%/*}/$earlier_link/"
  if [ -L "$1" ]; then
    case "$(readlink "$1")" in "$place"*) return 0 ;; *) return 1 ;; esac
  fi
  [ -f "$1" ] && PLACE=$place awk '
    NR == 1 { if (!/^#!/) exit; next }
    /^[ \t]*(#|$)/ { next }
    { commands++; if (sub(/^exec +["\047]?/, "") && index($0, ENVIRON["PLACE"]) == 1) own = 1 }
    END { exit !(commands == 1 && own) }' "$1" 2>/dev/null
}

# Sets `answered` to the version in the name of the folder that the link of that installation leads to.
read_earlier_version() {
  answered=''
  [ -d "$place" ] || return 0
  led=$(readlink "${place%/}") || return 0
  above=${place%/}
  led=${led#"${above%/*}/"}
  before=${earlier_leads_to%%\{version\}*}
  case "$led" in "$before"*) answered=${led#"$before"} ;; esac
  # The rest of the pattern is nothing or `-*`: the build after the last hyphen.
  # shellcheck disable=SC2295 # it is a pattern
  answered=${answered%${earlier_leads_to#*\{version\}}}
  is_version "$answered" || answered=''
}

# Asks a command of the product: `ended` is its code, $work/answered and $work/said are what it wrote. A version from
# before this installer may be a script for Bun, and where Bun is not on the PATH it ends with 127 before it did
# anything. It is asked once more with the folders where people have Bun, and what it starts finds Bun there too.
ask_command() { # a command, its arguments
  if "$@" >"$work/answered" 2>"$work/said" </dev/null; then ended=0; else ended=$?; fi
  [ "$ended" = 127 ] || return 0
  if (with_tools "$@") >"$work/answered" 2>"$work/said" </dev/null; then ended=0; else ended=$?; fi
}

# Sets `answered` to the version of a command, `named` when it is one of this product, and `earlier` when only the
# folder says so. A command that the shell cannot start has no version, wherever it leads.
ask_version() { # a command
  answered='' named='' earlier='' ended=''
  if [ -f "$1" ] && [ -x "$1" ]; then
    ask_command "$1" --version
    IFS= read -r av_line <"$work/answered" || av_line=''
    read_answer "$av_line"
  fi
  [ -z "$named" ] || return 0
  if is_earlier "$1"; then
    named=yes
    answered=''
    [ "${ended:-127}" -ge 126 ] || read_earlier_version
    [ -z "$answered" ] || earlier=yes
  fi
}

older() { # whether the first version is older than the second one, by the order of SemVer 2.0.0
  o_a=${1%%+*} o_b=${2%%+*}
  case "$o_a$o_b" in
    *-*) ;;
    *)
      o_a1=${o_a%%.*} o_ar=${o_a#*.} o_a2=${o_ar%%.*} o_a3=${o_ar#*.}
      o_b1=${o_b%%.*} o_br=${o_b#*.} o_b2=${o_br%%.*} o_b3=${o_br#*.}
      [ "$o_a1" -ne "$o_b1" ] && { [ "$o_a1" -lt "$o_b1" ]; return; }
      [ "$o_a2" -ne "$o_b2" ] && { [ "$o_a2" -lt "$o_b2" ]; return; }
      [ "$o_a3" -lt "$o_b3" ]
      return ;;
  esac
  printf '%s %s\n' "$1" "$2" | awk '
    function order(a, b) { return a < b ? -1 : a > b }
    function part(a, b) {
      if (a ~ /^[0-9]+$/ && b ~ /^[0-9]+$/) return order(a + 0, b + 0)
      if (a ~ /^[0-9]+$/) return -1
      if (b ~ /^[0-9]+$/) return 1
      return order(a "", b "")
    }
    function versions(a, b,   x, y, i, n, m, c, first, second) {
      sub(/\+.*/, "", a); sub(/\+.*/, "", b)
      first = index(a, "-") ? substr(a, index(a, "-") + 1) : ""
      second = index(b, "-") ? substr(b, index(b, "-") + 1) : ""
      sub(/-.*/, "", a); sub(/-.*/, "", b)
      split(a, x, "."); split(b, y, ".")
      for (i = 1; i <= 3; i++) if ((c = order(x[i] + 0, y[i] + 0)) != 0) return c
      if (first == "" || second == "") return (first == "") - (second == "")
      n = split(first, x, "."); m = split(second, y, ".")
      for (i = 1; i <= n && i <= m; i++) if ((c = part(x[i], y[i])) != 0) return c
      return order(n, m)
    }
    { exit !(versions($1, $2) < 0) }'
}

# The number of an ended run may belong to another program by now, and that one is no shell.
lock_is_held() { # optional lock link path, defaults to $lock
  owner=$(readlink "${1:-$lock}") && [ -n "$owner" ] || return 1
  if ! command -v ps >/dev/null; then kill -0 "$owner" 2>/dev/null; return; fi
  case "$(ps -o comm= -p "$owner" 2>/dev/null)" in *sh) return 0 ;; *) return 1 ;; esac
}

# One installation at a time. The link names its owner and appears in one step. Only one run removes the
# lock of an ended one, and it looks once more: another run may have replaced that lock in the meantime.
take_lock() {
  tries=0
  while ! ln -s "$$" "$lock" 2>/dev/null; do
    [ -w "$folder" ] || fail 1 "The folder $folder is not writable. Nothing was installed."
    if lock_is_held; then fail 2 "Another installation of $label is running."; fi
    tries=$((tries + 1))
    [ "$tries" -le 10 ] || fail 2 "The lock $lock cannot be taken. If no installation runs, remove it and $lock.takeover."
    if ln -s "$$" "$lock.takeover" 2>/dev/null; then
      takeover=yes
      lock_is_held || rm -f "$lock"
      rm -f "$lock.takeover"
      takeover=''
    else
      # A run killed while taking over leaves $lock.takeover pointing at its dead PID; reclaim it once gone.
      taker=$(readlink "$lock.takeover" 2>/dev/null) || taker=''
      if [ -n "$taker" ] && ! lock_is_held "$lock.takeover"; then
        sleep 1
        [ "$(readlink "$lock.takeover" 2>/dev/null)" = "$taker" ] && ! lock_is_held "$lock.takeover" && rm -f "$lock.takeover"
      else
        sleep 1
      fi
    fi
  done
  locked=yes
}

cleanup() {
  [ -z "$unpacked" ] || rm -rf "$unpacked"
  [ -z "$work" ] || rm -rf "$work" "$work.kept"
  [ -z "$takeover" ] || rm -f "$lock.takeover"
  [ -z "$locked" ] || rm -f "$lock"
  work='' takeover='' locked='' unpacked=''
}

report() { # action, previous version
  [ -n "$json" ] || return 0
  if [ -n "$2" ]; then previous="\"$2\""; else previous=null; fi
  printf '{"tool":"%s","action":"%s","fromVersion":%s,"toVersion":"%s"}\n' "$tool" "$1" "$previous" "$version"
}

last_line() { # file
  sed -n 's/^[[:space:]]*//; /./h; ${g;/./p;}' "$1"
}

# The installed command makes its service and its app follow its own version. It is asked after a repeat too: a
# run that was killed after the replacement left the old service, and the version alone does not tell. It has no
# time limit, its caller makes the signals wait, and what it writes to stderr stays in $work/said. An older release
# refuses on stdout, so its last line is the reason when stderr holds none.
ask_to_settle() { # arguments of the command, another command than the installed one
  # shellcheck disable=SC2086 # the block above holds the arguments as words
  ask_command "${2:-$target}" $1
  [ "$ended" = 0 ] || ended=1
  reason=$(last_line "$work/said")
  [ -n "$reason" ] || [ ! -s "$work/answered" ] || reason=$(last_line "$work/answered")
  # It follows a sentence and may precede one, so it carries its own space, and is nothing when nobody said why.
  case "$reason" in '') ;; *[.!?]) reason=" $reason" ;; *) reason=" $reason." ;; esac
  return "$ended"
}

# What it wrote is shown when all is well too. A version that answered once knows `settle`, and that is noted.
settle_command() { # version
  [ -n "$settle" ] || return 0
  if ask_to_settle "$settle"; then ended=0; else ended=1; fi
  [ ! -s "$work/said" ] || cat "$work/said" >&2
  [ "$ended" = 1 ] || knows_settle "$1" || printf '%s\n' "$1" >>"$home/settles"
  return "$ended"
}

knows_settle() { # version
  grep -Fqx "$1" "$home/settles" 2>/dev/null
}

# A returned version may know no `settle`. What it says about that is noise when its own way works. One that knows
# it is not asked in the older way: it has just said that it cannot. One that does not even tell its version is asked
# in the older way alone: it may answer a word it does not know with its help and the code 0.
# `runs` is then the version of the service, `confirmed` is empty when that is not the returned one.
settle_returned() { # version, whether only its folder tells it
  confirmed=yes runs=''
  if [ -z "$settle_earlier" ] || knows_settle "$1"; then settle_command "$1"; return; fi
  : >"$work/unknown"
  if [ -z "$2" ]; then
    if ask_to_settle "$settle"; then cat "$work/said" >&2; return; fi
    mv "$work/said" "$work/unknown"
  fi
  if ! ask_to_settle "$settle_earlier"; then
    cat "$work/unknown" "$work/said" >&2
    return 1
  fi
  cat "$work/said" >&2
  ask_which_runs "$1"
}

# A version from before this installer may refuse to take over from a newer one, and no later release can teach it. So
# the newer one, while it is still the command, is asked to hand over what it holds. It hears it before every return
# to a version that is not known to know `settle`, so it changes nothing when there is nothing to hand over.
hand_over() { # the version that returns
  [ -n "$leave_for_earlier" ] || return 0
  ! knows_settle "$1" || return 0
  if ask_to_settle "$leave_for_earlier"; then ended=0; else ended=1; fi
  cat "$work/said" >&2
  return "$ended"
}

# Before anything is replaced. A version that could not hand over stays, and takes back what it let go.
hand_over_or_stay() {
  [ -n "$previous" ] && [ -n "$current" ] && older "$version" "$current" || return 0
  ! hand_over "$version" || return 0
  refused=$reason
  settle_command "$current" ||
    fail 1 "$label $current could not hand over to version $version.$refused Version $current stays, but it did not confirm that its service runs."
  fail 1 "$label $current could not hand over to version $version.$refused Version $current stays and runs."
}

# A new version may change the data of the product so that the one before cannot read them any more. So they are copied
# while the product pauses, and they return together with the program. What SQLite keeps beside a database belongs to
# it: without its -wal a copy lacks the last writes.
each_data() { # file with the places, a function that gets a place and the name of its copy
  count=0
  while IFS= read -r inside <&8; do
    whole="$HOME/$inside"
    if [ -L "$whole" ]; then whole=$(readlink -f "$whole") || return 1; fi
    for beside in '' -wal -shm -journal; do
      count=$((count + 1))
      "$2" "$whole$beside" "$count" || return 1
    done
  done 8<"$1"
}

copy_data() { # place, name of its copy
  # SQLite makes its -shm anew, and one of another moment would only mislead it.
  case "$1" in *-shm) absent=yes ;; *) if [ -e "$1" ]; then absent=''; else absent=yes; fi ;; esac
  if [ -n "$absent" ]; then
    : >"$home/data.new/$2.none"
    return
  fi
  # A Mac copies without taking room when it is asked to; Linux does so by itself where it can.
  case "$system" in darwin-*)
    if cp -Rpc "$1" "$home/data.new/$2" 2>/dev/null; then return; fi
    rm -rf "$home/data.new/$2" ;;
  esac
  cp -Rp "$1" "$home/data.new/$2"
}

# A copy moves back, so this takes no room, and what a killed run has put back already is left alone.
put_back() { # place, name of its copy
  if [ -e "$home/data/$2" ]; then
    mkdir -p "${1%/*}" && rm -rf "$1" && mv "$home/data/$2" "$1"
  elif [ -e "$home/data/$2.none" ]; then
    rm -rf "$1"
  fi
}

# The newer of the two versions pauses the product and lets it go on, whichever of them is installed by then: the older
# one may be from before these words, and would take the service for one that its owner has stopped. So the newer one is
# noted under a name of its own, which a killed run leaves for the next.
note_newer() {
  rm -f "$home/newer"
  if [ -n "$previous" ] && older "$version" "$current"; then
    if [ -L "$home/replaced" ]; then
      led=$(readlink "$home/replaced")
      case "$led" in /*) ;; *) led="$home/$led" ;; esac
      ln -s "$led" "$home/newer"
      return
    fi
    newer_program="$home/replaced"
  elif [ -n "$added" ]; then
    ln -s "$home/$added/$start" "$home/newer"
    return
  else
    newer_program=$program
  fi
  ln -P "$newer_program" "$home/newer" 2>/dev/null || cp -Pp "$newer_program" "$home/newer"
}

resume_product() {
  [ -n "$resume" ] && [ -e "$home/newer" ] || return 0
  if ask_to_settle "$resume" "$home/newer"; then ended=0; else ended=1; fi
  cat "$work/said" >&2
  return "$ended"
}

# What a run notes of itself, once nothing of it is left to do.
forget_run() {
  rm -f "$home/unfinished" "$home/returning" "$home/newer"
  rm -rf "$home/data" "$home/data.new"
}

# Before anything is replaced. The copy gets its name when it is whole. Without one nothing is replaced.
keep_data_or_stay() {
  [ -n "$pause" ] && [ -n "$current" ] || return 0
  rm -rf "$home/data" "$home/data.new"
  note_newer
  if ask_to_settle "$pause" "$home/newer"; then
    mkdir -m 700 "$home/data.new"
    printf '%s\n' "$data" >"$home/data.new/places"
    if each_data "$home/data.new/places" copy_data && mv "$home/data.new" "$home/data"; then return; fi
    reason=" Its data could not be copied to $home."
  else
    cat "$work/said" >&2
  fi
  refused=$reason
  rm -f "$home/replaced" "$work/previous"
  if settle_returned "$current" "$current_earlier" && resume_product; then ended=0; else ended=1; fi
  forget_run
  [ "$ended" = 0 ] ||
    fail 1 "$label $version was not installed.$refused Version $current stays, but it did not confirm that its service runs."
  fail 1 "$label $version was not installed.$refused Version $current stays and runs."
}

# A version that does not start may not pause in its own way either. The one that returns replaces its service then.
# The folder stays until the program is back too: a run killed in between must not start the newer version on these data.
put_data_back() {
  [ -d "$home/data" ] || return 0
  : >"$home/data/back"
  [ -z "$pause" ] || [ ! -e "$home/newer" ] || ask_to_settle "$pause" "$home/newer" || cat "$work/said" >&2
  each_data "$home/data/places" put_back ||
    fail 1 "$label $version does not start.$refused The data from before it could not be put back from $home/data. They are safe there: see what is wrong above and run the same command again."
}

# The older way may find the service of the newer version at work and be content, so its code does not say which one
# runs. The command that is back may not know, and the one it replaced or the failed newer build may.
ask_which_runs() { # version
  for asked in "$target" "$home/replaced" "$failed_program"; do
    [ -n "$asked" ] && [ -x "$asked" ] || continue
    ask_command "$asked" status --brief --json
    [ "$ended" = 0 ] || continue
    state=$(cat "$work/answered")
    if printf '%s\n' "$state" | grep -Eq '"daemonState" *: *"not-applicable"'; then return; fi
    runs=$(printf '%s\n' "$state" | grep -o '"daemonVersion" *: *"[^"]*"' | head -n 1 | sed 's/.*: *"//; s/"$//')
    [ -z "$runs" ] || break
  done
  [ "$runs" = "$1" ] || confirmed=''
}

what_runs() {
  if [ -n "$runs" ]; then printf 'Its service runs version %s.' "$runs"; else printf 'Which version its service runs is not known.'; fi
}

# One rename, although the name may be a link to a folder already: a plain mv would move into that folder.
rename_over() { # from, to
  mv -fT "$1" "$2" 2>/dev/null || mv -fh "$1" "$2" 2>/dev/null || perl -e 'rename($ARGV[0], $ARGV[1]) or exit 1' "$1" "$2"
}

switch_link() { # where it leads, its name
  ln -s "$1" "$work/link"
  rename_over "$work/link" "$2"
}

# The product keeps its data in the folder above, and that may be keys. So a new one is for its owner alone, and one
# that is there keeps its mode.
make_home() {
  [ ! -d "$home" ] || return 0
  if [ ! -d "${home%/*}" ]; then
    [ -d "$HOME/.local/share" ] || mkdir -p "$HOME/.local/share"
    mkdir -m 700 "${home%/*}"
  fi
  mkdir -p "$home"
}

quoted() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

# An archive gets a folder of its own, and the link "current" leads to the one in use. So the replacement is one
# rename, every file has a path that stays, and the previous version is still whole when it has to return.
unpack() {
  if [ -z "$entry" ]; then
    chmod 755 "$work/$name"
    ready="$work/$name"
    program=$ready
    return
  fi
  make_home
  [ -d "$home/versions" ] || mkdir -p "$home/versions"
  unpacked=$(mktemp -d "$home/versions/$version.XXXXXX")
  added="versions/${unpacked##*/}"
  fresh=yes
  tar -tzf "$work/$name" >"$work/names" 2>/dev/null || fail 3 "$name is not an archive that this installer can read. Nothing was installed."
  if grep -Eq '^/|(^|/)\.\.(/|$)' "$work/names"; then fail 3 "$name has a file outside its folder. Nothing was installed."; fi
  tar -xozf "$work/$name" -C "$unpacked" || fail 1 "$name cannot be unpacked to $unpacked. Nothing was installed."
  chmod 755 "$unpacked"
  program="$unpacked/$start"
  [ -x "$program" ] || fail 3 "$name has no program $entry. Nothing was installed."
}

# Writes every file a process holds, its program among them, to $work/open. Fails when the list is not to be
# trusted: a file this script holds itself has to be in it, and no other account may run a program of this name,
# because nobody but that account sees what it holds.
list_open_files() {
  : >"$work/held"
  exec 9<"$work/held"
  if [ -d /proc/self/fd ]; then
    ls -l /proc/[0-9]*/exe /proc/[0-9]*/cwd /proc/[0-9]*/fd >"$work/open" 2>/dev/null || :
  else
    (PATH="$PATH:/usr/sbin"; lsof -nPw -Fn) >"$work/open" 2>/dev/null || :
  fi
  exec 9<&-
  grep -Fq "$(cd "$work" && pwd -P)/held" "$work/open" || return 1
  me=$(id -u)
  [ "$me" != 0 ] || return 0
  ps -A -o uid= -o comm= >"$work/processes" 2>/dev/null || return 1
  awk -v me="$me" -v name="$command_name" '
    { account = $1; sub(/^ *[0-9]+ +/, ""); sub(/.*\//, "") }
    account != me && substr($0, 1, 15) == substr(name, 1, 15) { theirs = 1 }
    END { exit theirs }' "$work/processes"
}

# A build of a working tree has a version with a hyphen, such as 1.2.0-dev.3. There may be many of them in a day,
# so one goes with the next installation, as soon as no process holds a file of it. A version whose program is
# Bun beside it stays its week: that process holds the file of Bun and none of the version.
drop_unused_builds() {
  for other in "$home"/versions/*-*.??????; do
    [ -d "$other" ] && [ ! -L "$other/.bun" ] && ! is_kept_version "$other" || continue
    [ -f "$work/open" ] || list_open_files || return 0
    grep -Fq "$(cd "$home/versions" && pwd -P)/${other##*/}/" "$work/open" || rm -rf "$other"
  done
}

is_kept_version() { # the folder of a version: the one in use, or the one --previous returns to
  led=$(readlink "$home/previous") || led=''
  led=${led#versions/}
  case "${1##*/}" in "${replaced##*/}" | "${added##*/}" | "${led%%/*}") return 0 ;; *) return 1 ;; esac
}

# A process that started with an earlier version may still read its files. So a version goes a week after it was
# replaced, and never while it is the last one before this.
drop_unused_versions() {
  [ -d "$home/versions" ] || [ -d "$home/bun" ] || return 0
  has_extra=''
  for other in "$home"/versions/*; do
    [ -e "$other" ] && ! is_kept_version "$other" || continue
    has_extra=yes; break
  done
  if [ -n "$has_extra" ]; then
    find "$home/versions" -mindepth 1 -maxdepth 1 -mtime +6 >"$work/old"
    while IFS= read -r other; do
      is_kept_version "$other" || rm -rf "$other"
    done <"$work/old"
  fi
  drop_unused_builds
  # Remove any legacy Bun runtime left by an earlier archive installation once no kept version links to it.
  for other in "$home"/bun/*; do
    [ -d "$other" ] || continue
    needed=''
    for folder_of in "$home"/versions/*/.bun; do
      if [ "$(readlink "$folder_of")" = "../../bun/${other##*/}" ]; then needed=yes; fi
    done
    [ -n "$needed" ] || rm -rf "$other"
  done
  rmdir "$home/bun" 2>/dev/null || :
  [ -n "$entry" ] || rmdir "$home/versions" 2>/dev/null || :
}

put_program() {
  replaced=$(readlink "$home/current") || replaced=''
  [ -z "$replaced" ] || touch "$home/$replaced"
  if [ -z "$added" ]; then
    # Noted before it is there: a run may be killed between the two.
    [ -L "$ready" ] || is_noted "$ready" || checksum "$ready" >>"$home/commands"
    mv -f "$ready" "$target"
    rm -f "$home/current"
    return
  fi
  touch "$home/$added"
  switch_link "$added" "$home/current" || fail 1 "$home/current cannot be replaced. Nothing was installed."
  unpacked=''
  [ "$(readlink "$target")" = "$home/current/$start" ] || switch_link "$home/current/$start" "$target"
}

return_program() {
  if [ -n "$replaced" ]; then switch_link "$replaced" "$home/current"; else rm -f "$home/current"; fi
  if [ -n "$added" ]; then
    [ -z "$fresh" ] || unpacked="$home/$added"
  fi
  # The command of an archive is mostly the same link before and after, and then there is nothing to move.
  [ "$(readlink "$target")" = "$(readlink "$work/previous")" ] && [ -n "$(readlink "$target")" ] || mv -f "$work/previous" "$target"
}

# The version in use is noted before it is replaced, so a run that ends the work of a killed one has it too. The
# note is the command as it was: the same file, or a link to where it led. An unpacked version is a link to its
# program, `versions/<folder>/<program>`; every other link names its place in full.
note_replaced() {
  rm -f "$home/replaced"
  [ -n "$current" ] || return 0
  led=$(readlink "$target") || led=''
  case "$led" in
    '') ln -P "$target" "$home/replaced" 2>/dev/null || cp -Pp "$target" "$home/replaced"; return ;;
    */.local/share/"$tool"/program/current/*) led="$(readlink "$home/current")/${led##*/program/current/}" ;;
    /*) ;;
    *) led="$folder/$led" ;;
  esac
  ln -s "$led" "$home/replaced"
}

# Puts the command back that `note_replaced` noted.
return_noted() {
  led=$(readlink "$home/replaced") || led=''
  case "$led" in
    versions/*)
      begin=${led#versions/*/}
      switch_link "${led%"/$begin"}" "$home/current"
      [ "$(readlink "$target")" = "$home/current/$begin" ] || switch_link "$home/current/$begin" "$target" ;;
    *)
      ln -P "$home/replaced" "$work/noted" 2>/dev/null || cp -Pp "$home/replaced" "$work/noted"
      rename_over "$work/noted" "$target"
      rm -f "$home/current" ;;
  esac
  rm -f "$home/replaced"
}

# A run that was killed after it copied the data may have left a version that changed them and does not work. Only that
# version can tell. When it does not run, the one before it returns with its data, and then this run does its own work.
# When the version from before is the one in place, it only has to go on from its pause.
end_killed_change() {
  [ -f "$home/unfinished" ] || return 0
  if [ "$current" = "$(cat "$home/unfinished")" ]; then
    rm -rf "$home/data"
    resume_product || :
    return 0
  fi
  [ -d "$home/data" ] || return 0
  [ -L "$home/replaced" ] || [ -f "$home/replaced" ] || return 0
  trap '' INT TERM HUP
  reason='' ended=1
  if [ -e "$home/data/back" ]; then
    :
  elif [ -f "$home/returning" ]; then
    if [ -n "$current" ] && settle_returned "$current" "$current_earlier" && resume_product; then ended=0; else ended=1; fi
  else
    if [ -n "$current" ] && settle_command "$current" && resume_product; then ended=0; else ended=1; fi
  fi
  if [ "$ended" = 0 ]; then
    rm -rf "$home/data"
  else
    refused=$reason version=$current
    put_data_back
    return_noted
    rm -rf "$home/data"
    read_current
    if settle_returned "$current" "$current_earlier"; then resume_product || :; fi
    say "  A run that was interrupted left $label ${version:-in a version} that does not start.$refused Version $current is back with its data."
    version=''
  fi
  confirmed=yes runs=''
  trap 'exit 130' INT TERM HUP
}

# Written whole or not at all: a run may be killed at any moment.
note_unfinished() {
  if [ -n "$previous" ]; then : >"$home/returning"; else rm -f "$home/returning"; fi
  printf '%s\n' "$current" >"$work/unfinished"
  mv -f "$work/unfinished" "$home/unfinished"
}

# A killed run left the version before it in `replaced`, and that is the last one known to work. It becomes the one
# --previous returns to, before anything new is noted over it. A killed return is another case: there the noted
# version is the newer one, and the next return ends the work, as long as the returned version answers.
close_killed_run() {
  [ -f "$home/unfinished" ] || return 0
  [ -L "$home/replaced" ] || [ -f "$home/replaced" ] || return 0
  [ "$current" != "$(cat "$home/unfinished")" ] || return 0
  [ ! -f "$home/returning" ] || [ -z "$current" ] || return 0
  keep_previous
}

# Whether --previous has only to end what a killed run began: the command is the version before a killed update
# already, because the update did not replace it or had put it back, or it is the version a killed return brought.
is_killed_run_at_its_end() {
  [ -n "$current" ] && [ -f "$home/unfinished" ] || return 1
  if [ "$current" = "$(cat "$home/unfinished")" ]; then [ ! -f "$home/returning" ]; else [ -f "$home/returning" ]; fi
}

# What --previous needs: the version that was replaced, and a script that knows how to return it.
keep_previous() {
  [ ! -f "$work/install.sh" ] || mv -f "$work/install.sh" "$home/install.sh"
  if [ ! -L "$home/replaced" ] && [ ! -f "$home/replaced" ]; then return; fi
  # A rename does nothing between two names of one file, and then the first name stays.
  rename_over "$home/replaced" "$home/previous"
  rm -f "$home/replaced"
}

take_script() {
  obtain install.sh
  verify install.sh
}

# Sets what `obtain` and `unpack` set for a release: the program and its version. The command before the first
# archive may be a file or a link of an installation of another kind, and it returns as what it was. It is tried
# in the folder of the command, because a script may look for its program from there.
take_previous() {
  [ -L "$home/previous" ] || [ -f "$home/previous" ] || fail 2 "No previous version of $label is kept here. Nothing was changed."
  led=$(readlink "$home/previous") || led=''
  case "$led" in
    versions/*)
      start=${led#versions/*/}
      added=${led%"/$start"}
      program="$home/$led" ;;
    *)
      ready="$work.kept"
      program=$ready
      # The kept one goes only when this one is in its place.
      ln -P "$home/previous" "$ready" 2>/dev/null || cp -Pp "$home/previous" "$ready" ;;
  esac
  ask_version "$program"
  version=$answered version_earlier=$earlier
  [ -n "$version" ] || fail 1 "The previous version of $label does not start on this computer. Nothing was changed."
}

# The version is here already. A run that was killed after the replacement left a note with the version before it,
# and then this one ends that work and says so.
settle_present() {
  # A version that came by a script of its own, or by a killed run, has no copy of this one for --previous.
  if [ -z "$previous" ] && { [ -f "$home/unfinished" ] || [ ! -f "$home/install.sh" ]; }; then take_script; fi
  trap '' INT TERM HUP
  make_home
  before=$version
  if [ -f "$home/unfinished" ]; then before=$(cat "$home/unfinished"); fi
  # The killed run may have ended before the replacement, and then the noted version is this one.
  # Release the extra hard link before settling so unlinking does not advance ctime after settle.
  [ "$before" != "$version" ] || rm -f "$home/replaced"
  { settle_replaced && resume_product; } || fail 1 "$label $version is installed, but it does not start.$reason"
  keep_previous
  forget_run
  trap 'exit 130' INT TERM HUP
  if [ -n "$previous" ] && [ -z "$confirmed" ]; then
    say "  Only the command of $label is version $version. $(what_runs)"
  fi
  if [ "$before" = "$version" ]; then
    if [ -n "$previous" ]; then
      say "  An update of $label was interrupted before it replaced version $version, which is still installed."
    else
      say "  $label $version is already installed."
    fi
    report noop "$version"
  else
    say "  $label $version was installed by a run that was interrupted. The rest is done now."
    if [ -n "$before" ]; then report "$replacement" "$before"; else report installed ""; fi
  fi
}

settle_replaced() {
  if [ -n "$previous" ]; then settle_returned "$version" "$version_earlier"; else settle_command "$version"; fi
}

# From the rename to the last answer a signal waits: the command, its service and its app change together. The
# previous program stays the same file and not a copy of it, because a service may hold other names of it.
replace_command() {
  trap '' INT TERM HUP
  make_home
  hand_over_or_stay
  note_unfinished
  note_replaced
  [ -z "$current" ] || ln -P "$target" "$work/previous" 2>/dev/null || cp -Pp "$target" "$work/previous"
  keep_data_or_stay
  put_program
  # Release the extra hard link to a single-file previous binary before its service starts, so replacing
  # `$home/previous` in `keep_previous` does not advance ctime of `$target` after `settle_returned`.
  if [ -n "$previous" ] && [ -z "$added" ]; then rm -f "$home/previous"; fi
  if settle_replaced && resume_product; then
    keep_previous
    drop_unused_versions
    forget_run
    trap 'exit 130' INT TERM HUP
    return
  fi
  [ -n "$current" ] || fail 1 "$label $version is installed, but it does not start.$reason"
  refused=$reason
  # It may have taken over before it failed. Whether it can hand over now is not known, and the return goes on.
  [ -n "$previous" ] || hand_over "$current" || :
  put_data_back
  if [ -n "$previous" ] && [ -z "$added" ]; then
    mv -f "$target" "$home/previous"
  elif [ -z "$previous" ]; then
    if [ -z "$added" ]; then
      mv -f "$target" "$work/failed"
      failed_program="$work/failed"
    else
      failed_program="$home/$added/$start"
    fi
  fi
  return_program
  # Release the extra hard link to the returned binary before its service starts, so unlinking does not advance ctime.
  rm -f "$home/replaced"
  if ! settle_returned "$current" "$current_earlier" || ! resume_product; then
    forget_run
    fail 1 "$label $version does not start.$refused Version $current is back, but it did not confirm that its service runs."
  fi
  forget_run
  [ -n "$confirmed" ] || fail 1 "$label $version does not start.$refused Only the command is version $current again. $(what_runs)"
  fail 1 "$label $version does not start.$refused Version $current is back and runs."
}

# Sets `version` from a release whose signature and checksums match.
read_release() {
  [ -n "$from" ] || find_release
  obtain SHA256SUMS
  verify_signature
  obtain manifest.json
  verify manifest.json
  version=$(manifest_field version)
  if [ "$(manifest_field schema)" != stitch-release/1 ] || [ "$(manifest_field tool)" != "$tool" ] || ! is_version "$version"; then
    fail 3 "This is not a release of $label that this installer can read. Nothing was installed."
  fi
  [ -z "$from" ] || verify_folder
  [ -z "$wanted" ] || [ "$wanted" = "$version" ] || fail 3 "The release is version $version, not $wanted. Nothing was installed."
}

is_noted() { # a file
  [ -f "$home/commands" ] && grep -Fqx "$(checksum "$1" 2>/dev/null)" "$home/commands"
}

# Whether an installer of this product put the command there. It says so of a command that no longer starts, too.
is_put_here() {
  if [ -L "$target" ]; then
    case "$(readlink "$target")" in */.local/share/"$tool"/program/*) return 0 ;; *) return 1 ;; esac
  fi
  [ -f "$target" ] && is_noted "$target"
}

# Sets `current` to the version of the command that is here, or to nothing when it does not answer. An installation
# of another kind is known by its answer, or by the folder the product describes. Anything else in that place is somebody's own, and only they can say
# whether it may go.
read_current() {
  current='' current_earlier=''
  [ -e "$target" ] || [ -L "$target" ] || return 0
  ask_version "$target"
  current=$answered current_earlier=$earlier
  [ -z "$named" ] || return 0
  ! is_put_here || return 0
  away="Move it away and run the same command again: mv $(quoted "$target") $(quoted "$target.mine")"
  case "$ended" in 126 | 127)
    # The first line names what is missing; `env` may add advice after it.
    fail 2 "$target does not start here (code $ended: $(sed '/^[[:space:]]*$/d' "$work/said" | head -n 1)), so it cannot say whether it is $label, and this installer did not put it there. Nothing was changed. Make it start, or let it go. $away" ;;
  esac
  fail 2 "$target is not a command of $label: this installer did not put it there, and it does not answer --version as $label. Nothing was changed. $away"
}

# Sets `program` to the one of the release, checked and ready to be put in its place.
take_from_release() {
  name=$(program_for "$system")
  tfr_found=''
  while read -r _ tfr_name || [ -n "$tfr_name" ]; do
    tfr_name=${tfr_name#\*}
    if [ "$tfr_name" = "$name" ]; then tfr_found=yes; break; fi
  done <"$work/SHA256SUMS"
  [ -n "$tfr_found" ] || fail 2 "This release has no build for this computer: $name."
  say ""
  if [ -n "$from" ]; then
    say "  Reading $label $version from $from"
    obtain "$name"
  else
    say "  Downloading $label $version"
    if [ -t 2 ]; then obtain "$name" --progress-bar; else obtain "$name"; fi
  fi
  verify "$name"
  take_script
  unpack
  started=$("$program" --version </dev/null) || fail 1 "The program does not start on this computer. Nothing was installed."
  [ "${started##* }" = "$version" ] || fail 3 "The program says that it is $started, not $version. Nothing was installed."
}

path_hint() {
  case ":${PATH:-}:" in *":$folder:"*) return 0 ;; esac
  say ""
  say "  Add it to your PATH, so that a new terminal finds \"$command_name\":"
  # shellcheck disable=SC2088,SC2016 # a person copies these lines, so nothing in them is expanded here
  case "${SHELL:-}" in
    */fish) say '    fish_add_path ~/.local/bin' ;;
    */bash) say "    echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> ~/.bashrc" ;;
    *) say "    echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> ~/.zshrc" ;;
  esac
}

next_step() {
  [ -z "$json" ] && [ -n "$setup" ] || return 0
  # The script itself arrives on stdin, so the questions need the terminal. macOS cannot wait for input
  # on /dev/tty, so this opens the terminal by its own name.
  if [ -z "$from" ] && terminal=$(tty <&2) && [ -r "$terminal" ]; then
    # shellcheck disable=SC2086 # the block above holds the arguments as words
    "$target" $setup <"$terminal" || say "  $label $version is installed. To answer the questions later: $target $setup"
  else
    say ""
    say "  Next, in a terminal: $target $setup"
    say ""
  fi
}

main() {
  from='' json='' pubkey='' wanted='' tag='' with_account='' work='' takeover='' locked='' version='' confirmed=yes runs='' unpacked='' replaced='' added='' ready='' fresh='' previous='' replacement=updated version_earlier='' openssl_rawin='' failed_program=''
  exec 3>&1
  while [ $# -gt 0 ]; do
    case "$1" in
      --version | --from | --pubkey)
        [ $# -ge 2 ] && [ -n "$2" ] || fail 1 "$1 needs a value."
        case "$1" in --version) wanted=$2 ;; --from) from=$2 ;; --pubkey) pubkey=$2 ;; esac
        shift ;;
      --json) json=yes; exec 3>&2 ;;
      --previous) previous=yes replacement=returned ;;
      --no-install-bun) ;;
      *) fail 1 "Unknown option: $1. Known: --version, --from, --pubkey, --json, --previous, --no-install-bun." ;;
    esac
    shift
  done
  [ -n "${HOME:-}" ] || fail 1 "HOME is not set."
  [ -z "$wanted" ] || is_version "$wanted" || fail 1 "--version needs a version such as 1.2.3, not $wanted."
  [ -z "$previous" ] || [ -z "$from$wanted" ] || fail 1 "--previous takes the version that is kept here, so it goes without --from and --version."
  [ -z "$pubkey" ] || [ -r "$pubkey" ] || fail 1 "The key file $pubkey is not readable."
  if [ -z "$from$previous" ]; then
    case "$release_address" in
      '' | https://*) protocols='=https' ;;
      http://127.0.0.1:*) protocols='=http' ;;
      *) fail 2 "The release address must use https." ;;
    esac
    command -v curl >/dev/null || fail 1 "This installer needs curl."
  fi

  detect_system
  folder="$HOME/.local/bin"
  target="$folder/$command_name"
  home="$HOME/.local/share/$tool/program"
  # What the command leads to inside a version.
  start=$entry
  lock="$folder/.$command_name-install.lock"
  [ -d "$folder" ] || mkdir -p "$folder"
  trap cleanup EXIT
  trap 'exit 130' INT TERM HUP
  take_lock
  # The command is replaced by one rename, so what a killed run left holds nothing that is needed.
  for stale in "$folder/.$command_name-install".?????? "$folder/.$command_name-install".??????.kept; do
    [ -e "$stale" ] || [ -L "$stale" ] || continue
    rm -rf "$stale"
  done
  # Beside the target, so the last step is one atomic rename.
  work=$(mktemp -d "$folder/.$command_name-install.XXXXXX")

  read_current
  end_killed_change
  close_killed_run
  if [ -n "$previous" ]; then
    if is_killed_run_at_its_end; then
      version=$current version_earlier=$current_earlier
      settle_present
      return
    fi
    take_previous
    # After a version that did not answer was replaced, the one kept is the one in use.
    [ "$version" != "$current" ] || fail 2 "No previous version of $label is kept here. Nothing was changed."
    replace_command
    if [ -n "$confirmed" ]; then
      say "  $label $version is back."
    else
      say "  Only the command of $label returned to $version. $(what_runs)"
    fi
    report "$replacement" "$current"
    return
  fi

  read_release
  if [ "$current" = "$version" ]; then
    settle_present
    cleanup
    next_step
    return
  fi
  if [ -n "$current" ] && older "$version" "$current"; then
    fail 2 "$label $current is installed. It is not replaced with the older version $version."
  fi
  take_from_release
  replace_command
  say "  Installed $label $version to $target"
  if [ -n "$current" ]; then report "$replacement" "$current"; else report installed ""; fi
  cleanup
  [ -n "$json" ] || path_hint
  next_step
}

# The last line starts the work, so an interrupted download of this script does nothing.
main "$@"
