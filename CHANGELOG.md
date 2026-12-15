# Changelog

## 0.5.0

- `hg db`: bazy danych serwera (lista, tworzenie, dane logowania, nowe hasło, tabele), zapytania
  `hg db query` i konsola `hg db shell` (tylko odczyt, zmiany po `--write`), udostępnianie bazy
  innemu serwerowi (`share`, `unshare`). Usuwanie bazy zostaje w panelu.
- `hg connect`: połączenia między Twoimi serwerami (`ls`, `add`, `rm`) i hasło serwera Redis
  albo PostgreSQL (`creds`).
- Wymaga API z dostępem tokenów CLI do baz i Connect.

## 0.4.0

Pierwsze publiczne wydanie.

- Logowanie przez panel (`hg login`) i tokenem (`hg login --token`), `hg logout`, `hg whoami`.
- Serwery: `hg servers`, `hg status`, zasilanie, `hg logs -f`, `hg console`.
- Wdrażanie: `hg link`, `hg diff`, `hg deploy` (też `--clean` z kopią zapasową), `hg rollback`,
  `hg deploys`, `hg dev`, `hg pull`.
- `hg files`, `hg backup` i `hg transfer`.
- Instalatory dla Windows, Linux i macOS, podpisane aktualizacje przez `hg update`.
