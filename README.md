# HyperGrid CLI

[![CI](https://github.com/HyperGridCloud/cli/actions/workflows/ci.yml/badge.svg)](https://github.com/HyperGridCloud/cli/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@hypergridcloud/cli)](https://www.npmjs.com/package/@hypergridcloud/cli)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

`hg` zarządza serwerami [HyperGrid](https://hypergrid.pl) z terminala: wdrażanie kodu, logi, konsola,
pliki, kopie zapasowe i przenosiny z innego hostingu.

```console
$ hg login
$ hg link moj-bot
$ hg deploy
```

## Instalacja

**Windows (PowerShell)**

```powershell
irm https://get.hypergrid.pl/cli.ps1 | iex
```

**Linux i macOS**

```sh
curl -fsSL https://get.hypergrid.pl/cli | sh
```

**npm** (Node.js 22+)

```sh
npm install -g @hypergridcloud/cli
```

Instalator pobiera jeden plik `hg` (Node.js jest w środku), sprawdza jego sumę SHA-256 i dodaje go do
`PATH`. Uprawnienia administratora nie są potrzebne. Aktualizacja: `hg update`.

## Komendy

### Konto

| Komenda | Opis |
| --- | --- |
| `hg login` | logowanie przez panel: otwiera stronę z kodem, Ty klikasz „Zezwól” |
| `hg login --token hgp_…` | logowanie tokenem (CI, serwery) |
| `hg logout` | odwołuje token i usuwa go z komputera |
| `hg whoami` | zalogowane konto i ważność tokenu |
| `hg update` | aktualizacja CLI; `--dry-run` tylko sprawdza |

### Serwery

| Komenda | Opis |
| --- | --- |
| `hg servers` | lista serwerów z zasobami |
| `hg status [serwer]` | stan na żywo: CPU, RAM, dysk, czas działania |
| `hg start` · `stop` · `restart` · `kill [serwer]` | zasilanie; czeka na faktyczną zmianę stanu |
| `hg logs [serwer] [-f]` | ostatnie logi, z `-f` na żywo |
| `hg console [serwer]` | konsola interaktywna (`.exit` albo Ctrl+C kończy) |

### Wdrażanie

| Komenda | Opis |
| --- | --- |
| `hg link [serwer]` | łączy bieżący folder z serwerem (`hypergrid.json`) |
| `hg diff` | pliki nowe, zmienione i do usunięcia |
| `hg deploy` | wysyła tylko zmiany, sprawdza sumy i restartuje bota |
| `hg deploy --clean` | wysyła wszystko od nowa po pełnej kopii zapasowej |
| `hg dev` | po każdym zapisie wysyła zmienione pliki i pokazuje konsolę |
| `hg pull` | pobiera z serwera pliki, których nie masz lokalnie; niczego nie usuwa |
| `hg deploys` | historia wdrożeń |
| `hg rollback` | cofa ostatnie wdrożenie (do 5 wstecz) |
| `hg unlink` | odłącza folder od serwera |

`hg deploy` przyjmuje `--dry-run`, `--no-delete`, `--no-restart`, `-m <opis>` i `--yes`. Pliki z
`.gitignore`, `node_modules` i dane zapisywane przez bota nigdy nie są nadpisywane ani usuwane.

### Pliki, kopie, przenosiny

| Komenda | Opis |
| --- | --- |
| `hg files ls` · `cat` · `get` · `put` · `mv` · `mkdir` · `rm` | pojedyncze pliki na serwerze |
| `hg backup ls` · `create` · `restore` · `rm` | kopie zapasowe |
| `hg transfer` | przenosiny bota z innego hostingu przez SFTP |

### Bazy danych i Connect

| Komenda | Opis |
| --- | --- |
| `hg db ls` · `create` · `creds` · `password` · `tables` | bazy PostgreSQL serwera |
| `hg db query "sql"` · `hg db shell` | zapytania (tylko odczyt, chyba że dodasz `--write`) |
| `hg db share <serwer>` · `unshare` | udostępnienie bazy innemu Twojemu serwerowi |
| `hg connect ls` · `add <serwer>` · `rm` · `creds` | połączenia między Twoimi serwerami (Redis, PostgreSQL, API innego bota) |

Bazę usuwasz tylko w panelu, bo znikają wtedy wszystkie dane bez kopii.

Serwer wskazujesz nazwą, ID albo początkiem ID (`-s 766e`). Bez tego `hg` używa `hypergrid.json`
z bieżącego folderu, jedynego serwera na koncie albo pyta.

## Automatyzacja

Komendy przyjmują `--json` (wynik dla skryptów). W CI wystarczy token z panelu:

```yaml
- run: npx @hypergridcloud/cli deploy --server moj-bot --yes
  env:
    HG_TOKEN: ${{ secrets.HG_TOKEN }}
```

| Zmienna | Znaczenie |
| --- | --- |
| `HG_TOKEN` | token zamiast zapisanego logowania |
| `HG_API_URL` | inny adres API |
| `HG_CONFIG_DIR` | inny folder konfiguracji niż `~/.hypergrid` |
| `HG_NO_UPDATE_CHECK` | wyłącza powiadomienia o nowej wersji |
| `NO_COLOR` | wyłącza kolory |

Kody wyjścia: `0` sukces, `1` błąd, `2` złe użycie, `3` brak logowania, `4` brak uprawnień,
`5` konflikt.

## Bezpieczeństwo

- `hg` nie widzi hasła ani kodu MFA. Logowanie zatwierdzasz w panelu.
- Token leży w `~/.hypergrid/credentials.json` (uprawnienia `600` na Linux i macOS) i nigdy nie jest
  wypisywany w całości.
- Token z CLI ma ograniczony zakres: płatności, ustawienia konta, usuwanie i udostępnianie serwerów
  oraz usuwanie baz danych wymagają panelu. Tokeny CI (z panelu) nie mają dostępu do baz ani Connect.
- Aktualizacje są podpisane kluczem Ed25519. `hg update` odrzuca plik bez prawidłowego podpisu
  i sumy SHA-256.

## Rozwój

```sh
pnpm install
pnpm dev --help        # uruchomienie z kodu
pnpm test              # testy (vitest)
pnpm typecheck
pnpm build             # dist/hg.mjs, jeden plik bez zależności
```

Wydania powstają z tagu `cli-v<wersja>` (zob. [`.github/workflows/release.yml`](.github/workflows/release.yml)).

## Licencja

[MIT](LICENSE)
