# Audyt porównawczy: Postline vs RF24 Publisher

Data: 2026-12-16  
Zakres: read-only analiza źródeł Postline oraz gałęzi `feat/native-publishing-drive-archive` repozytorium RF24.  
Decyzja: adaptacja wybranych komponentów Postline; bez wymiany całej aplikacji.

## 1. Źródło i licencja

- Projekt: https://github.com/adeel1608/social-media-scheduler
- Licencja: MIT (sprawdzony plik LICENSE; zachować copyright i tekst licencji dla skopiowanych/zmodyfikowanych fragmentów).
- Ostatnio przeanalizowany kod Postline: commit `6c3b26f31939ae81e9304082716746e7024e677b`.
- Postline deklaruje oficjalne adaptery Instagram, TikTok i YouTube, mock-tested. Autor jawnie zaznacza, że publikacja na żywych kontach nie została zweryfikowana; nie traktować testów mock jako dowodu gotowości produkcyjnej.

## 2. Porównanie architektury

| Obszar | RF24 Publisher | Postline | Decyzja |
|---|---|---|---|
| Runtime | Node.js na Railway | React/Vite + Hono Cloudflare Worker | Zachować Railway; nie przenosić runtime |
| Wejście MP4 | Odbiór gotowych MP4 z istniejącego generatora | Browser upload do UploadThing | Zachować RF24 intake |
| Metadane | Istniejące socialMeta z generatora | Composer per platform | Zachować istniejące metadane; mapować bez generowania |
| Akceptacja | Telegram approve/reject, kontrola approvera | Właściciel zatwierdza w aplikacji | Zachować Telegram |
| Archiwum | Google Drive, checksumy, sidecar JSON | UploadThing + retencja | Zachować Google Drive |
| Baza | Istniejący projekt Supabase RF24 | Rozbudowany schemat Postline | Zachować bazę RF24 i jej model |
| Publikacja | Native YouTube/TikTok/Instagram adapters and runtime endpoints implemented; Postiz removed | Official platform API adapters | Independently implemented RF24 adapters informed by audited patterns |
| Idempotencja | Durable provider-state and idempotency integrated into native runtime | Stable target keys and durable state | Implemented against RF24 shorts_publications |
| Retry / reconciliation | Bounded provider reconciliation; no blind replay after ambiguous publish | No automatic retry of ambiguous final publish | Implemented with provider-specific state gates |
| Harmonogram | Brak; sync ręczny | Cloudflare Cron + Queues | Nie przenosić/nie aktywować |
| Sekrety | Railway server-side env | Worker secrets | Zachować Railway secrets |

## 3. Moduły do wykorzystania

### A. Wzorce przeanalizowane i zaadaptowane niezależnie

1. `packages/platforms/src/youtube.ts` — OAuth, walidacja, resumable upload, polling, statusy i rozróżnienie błędów.
2. `packages/platforms/src/tiktok.ts` — OAuth, Direct Post, upload i polling; respektować creator privacy options oraz audyt aplikacji.
3. `packages/platforms/src/instagram.ts` — Reels container, status kontenera i osobny etap media_publish.
4. `packages/platforms/src/http.ts` — timeouty, bezpieczne URL-e sesji uploadu, normalizacja błędów i klasyfikacja ambiguous.
5. Wybrane testy kontraktowe adapterów oraz testy przypadków 308/resumable, błędów 429/5xx, timeoutów i niejednoznacznego wyniku.
6. Wzorce z `apps/worker/src/publisher.ts`: write-ahead marker przed nieidempotentnym wywołaniem, osobny status per platforma, polling bez powtarzania publish, reconciliation.

### B. Zachować w RF24

- `src/shortsPipeline.ts` jako warstwę intake, walidacji, Telegram approval i API operacyjnego.
- `src/googleDrive.ts` oraz rejestr `shorts_archives`.
- `src/publicationIdentity.ts` i `src/publicationSessionCrypto.ts` — po code review i podłączeniu do runtime.
- Istniejące tabele RF24 i magazyn plików Supabase.
- Zasada, że zatwierdzenie Telegramem nie publikuje automatycznie filmu.

### C. Nie przenosić

- Frontendu Postline i jego composera.
- UploadThing, publicznego modelu URL-i mediów ani jego limitów retencji.
- Cloudflare Worker, Cron, Queue, Wrangler, Turnstile, Resend.
- Modelu wielu kont/owner auth Postline.
- Automatycznego harmonogramu i dispatchera.

## 4. Ważne niezgodności i ryzyka

1. Adaptery Postline zależą od `@scheduler/shared` (Zod schemas, media validation, metrics, bounded fetch, crypto). Nie można skopiować samych trzech plików platform i oczekiwać kompilacji. Należy przenieść minimalny, audytowany podzbiór zależności albo napisać cienkie adaptery RF24 na bazie sprawdzonych przepływów.
2. Model danych Postline (`posts`, `post_targets`, konta OAuth, media assets, publish attempts) nie jest zgodny z `shorts_assets` i `shorts_publications`. Nie kopiować migracji Postline wprost.
3. Instagram wymaga publicznie osiągalnego URL MP4. Trzeba przygotować krótkotrwały, ograniczony URL po stronie publishera; nie wystawiać service-role ani publicznego bucketu.
4. TikTok wymaga uprawnienia `video.publish`, odczytu creator info przed Direct Post, zgody użytkownika dla konkretnego posta i audytu aplikacji dla publicznej widoczności.
5. YouTube musi pozostać private-only podczas testów; publiczna widoczność wymaga osobnego sprawdzenia audytu i osobnej zgody operatora.
6. W RF24 istniejący generator ma endpointy pobierania jobów/plików bez wykrytego middleware autoryzacyjnego. To nadal blokuje bezpieczne włączenie produkcyjnego sync. Generator pozostaje poza zakresem zmian.
7. Testy Postline są głównie mockowane. Potrzebne osobne testy kontraktowe i kontrolowany test prywatny po osobnej zgodzie.

## 5. Kolejność wdrożenia

1. Dodać wymagane informacje MIT i przenieść minimalny wspólny transport HTTP oraz typy do RF24.
2. Zastąpić wstępny `src/youtube.ts` adapterem bazującym na Postline; dopasować wejście do niezmienionego `metadata.socialMeta`, istniejącego MP4 i modelu RF24. Podłączyć stabilny idempotency key, zaszyfrowaną sesję uploadu i trwałe identyfikatory.
3. Dodać TikTok adapter i testy kontraktowe.
4. Dodać Instagram Reels adapter i testy kontenera/publikacji/reconciliation.
5. Zintegrować wszystkie trzy z tabelą `shorts_publications`; rozdzielić status per provider; nie wykonywać niejednoznacznych retry.
6. Legacy Postiz runtime has now been removed; obsolete Railway variables remain unused and are not read by the application.
7. Keep schedules disabled and publishing switches false until isolated database and provider tests are complete.

## 6. Granice zgody

Ten audyt i implementacja w gałęzi roboczej nie upoważniają do:
- modyfikacji generatora Railway;
- migracji bazy produkcyjnej;
- wdrożenia produkcyjnego;
- rejestracji webhooków produkcyjnych;
- aktywacji harmonogramu;
- uzbrojenia publikacji lub wysłania prawdziwego filmu.

Każde z powyższych wymaga osobnej zgody właściciela.
