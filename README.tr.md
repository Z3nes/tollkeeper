# Tollkeeper

*Read in [English](README.md).*

**Tollkeeper**, Windows için yerel, abonelik tabanlı (ek API ücreti yok) bir **CEO → Worker → Reviewer → CEO** yazılım geliştirme orkestratörüdür. Kendi kurulu yapay zekâ CLI araçlarınızı (Codex, Claude Code, Antigravity veya MCP destekli özel CLI'lar) Host kapı bekçiliği altında, yalıtılmış kopyalarda çalıştırır; kota rezervlerini korur; her derleme/testi yerel olarak doğrular ve değişiklikleri yalnızca sizin onayınızla uygulanan yamalar halinde teslim eder.

> **Sorumluluk reddi:** Tollkeeper **OpenAI, Anthropic veya Google ile bağlantılı değildir**. Her kullanıcının kendi kurulu CLI'larını ve aboneliklerini kullanır; ücretli API yönlendirmesi yapmaz.

---

## Ekran Görüntüleri

### Yeni Görev Paneli
![Tollkeeper Yerel Panel — Demo proje kısayolu ile Yeni Görev ekranı](docs/images/new-task.png)

### Canlı Koşu (Devam Ediyor)
![Tollkeeper Canlı Koşu panelinde CEO, Worker ve Reviewer ilerleme aşamaları](docs/images/dashboard-running.png)

### Canlı Koşu (Tamamlandı ve Doğrulandı)
![Tollkeeper tamamlanan koşu özeti — Host doğrulaması, Reviewer onayı ve teslim yaması](docs/images/dashboard-complete.png)

### Sağlayıcılar Arası Rol Seçimi (CEO / Worker / Reviewer)
![Tollkeeper CEO, Worker ve Reviewer sağlayıcı, model ve efor seçicileri](docs/images/providers.png)

---

## Neden Tollkeeper?

Tek ajanlı araçlar veya araç içi çoklu ajan modları genellikle tek bir sağlayıcıyı, tek bir kota havuzunu ve özgün deponuza doğrudan yazma iznini paylaşır. Tollkeeper **planlama**, **uygulama**, **inceleme** ve **Host doğrulamasını** ayırır:

- **Sağlayıcılar arası roller:** CEO, Worker ve Reviewer rollerine farklı sağlayıcılar ve modeller atayın (`codex`, `claude`, `antigravity-claude`, `antigravity-gemini` veya `auto`).
- **Çapraz sağlayıcı incelemesi:** `different-from-worker` politikasıyla Worker'ın yamasını başka bir sağlayıcıdan gelen Reviewer'a inceletin.
- **Rezerv korumalı kota zamanlaması:** CodexBar üzerinden 5 saatlik ve haftalık pencereleri korur; gündüz ve gece için ayrı rezervler ve görev içi checkpoint ile otomatik bekleme/sürdürme sağlar.
- **İşletim sistemi sandbox'ı + Host kapı bekçiliği:** Codex, ağı kapalı Windows **MXC AppContainer** sandbox içinde çalışır; Windows üzerinde yerleşik OS sandbox'ı olmayan sağlayıcılar (`claude`, `antigravity`, `generic-cli`) yerleşik araçları kapalı olarak **host-only** MCP kapı bekçiliğiyle çalışır.
- **Yalnızca yama teslimi:** Ajanlar özgün deponuza asla doğrudan yazmaz. Değişiklikler tek kullanımlık kopyada doğrulanır ve yalnız `tollkeeper apply` (drift denetimli) ile uygulanır.
- **Özel varlık yer tutucuları (`agentExclude`):** Dışlanan görseller (PNG, JPG, WebP, AVIF, GIF) ajan kopyasına aynı boyut ve alfa kanalını koruyan nötr gri yer tutucularla girer; diğer dışlanan dosyalar hiç kopyalanmaz. Host kendi doğrulama derlemesinde gerçek dosyaları kullanır ve dışlanan yola dokunan teslimi reddeder (`AGENT_EXCLUDED_PATH`).
- **Gece kuyruğu ve Task Scheduler:** Görevleri gece boyunca sırayla çalıştırır, bilgisayarı uyanık tutar, kota dolunca aynı grant üzerinden bekleyip devam eder ve seçili dilde sabah `summary.md` üretir.
- **Koşu içi sağlayıcı yeniden doğrulaması:** Her CLI ikilisi `.state/provider-versions.json` içinde `(sürüm, sha256)` ile sabitlenir. `claude` ve `agy` yama güncellemeleri koşu başında otomatik çevrimdışı doğrulanır; Codex sürümleri açık kullanıcı onayı ve MXC uygunluğu gerektirir.
- **Birlikte çalışma (Coexistence):** Host yalnızca kendi başlattığı süreçleri Windows Job Object ile yönetir; sizin açık `codex.exe`, `claude.exe` veya `agy.exe` oturumlarınıza asla dokunmaz.

---

## Mimari

```mermaid
flowchart LR
  User["Kullanıcı (CLI / Panel / Tepsi)"] --> Host["Tollkeeper Host Kapı Bekçisi"]
  Host --> Ledger["Hash Zincirli Grant Defteri (.state/)"]
  Host --> Quota["Kota Koruması (CodexBar)"]
  Host --> Copy["Tek Kullanımlık Kopya + Yer Tutucular"]
  Host --> CEO["CEO Oturumu (Plan ve Kapanış)"]
  Host --> Worker["Worker Oturumu (MXC Sandbox veya Host MCP)"]
  Host --> Reviewer["Reviewer Oturumu (Salt-Okunur Çapraz Sağlayıcı)"]
  Worker --> Copy
  Copy --> Verify["Host Derleme ve Test Doğrulaması"]
  Verify --> Reviewer
  Reviewer --> Patch["Doğrulanmış Teslim Yaması"]
  Patch -->|"tollkeeper apply (drift denetimi)"| Repo["Özgün Depo"]
```

---

## Gereksinimler

- **İşletim sistemi:** Windows 11 (x64)
- **Node.js:** `>=24.0.0 <25` (`node --version`)
- **Git:** Windows Git (`git.exe`)
- **Sağlayıcı CLI'ları** (kendi aboneliklerinizle oturum açılmış):
  - OpenAI Codex CLI (`codex.exe`)
  - Anthropic Claude Code (`claude.exe`)
  - Google Antigravity CLI (`agy.exe`) — isteğe bağlı, iki ayrı kota havuzuyla (`antigravity-gemini` ve `antigravity-claude`)
- **CodexBar CLI** (`codexbar-cli.exe`): Modelsiz provalar için **isteğe bağlı**, canlı abonelik kota koruması ve gece bekleme/sürdürme için **gerekli**.

---

## Kurulum ve İlk Çalıştırma

### 1. Kurulum ve Başlatma (`init`)

```powershell
npm ci
npm start -- init
```

`tollkeeper init` (`npm start -- init`), `where.exe` ve bilinen Windows kurulum yollarıyla CLI'ları otomatik algılar, `"language": "auto"` ayarlar, `agentExclude` ve `projects` alanlarını boş bırakır ve `.gitignore` kapsamındaki `tollkeeper.config.json` dosyasını oluşturur. (Örnek dosya: `tollkeeper.config.example.json`.)

### 2. Sistem Tanısı (`doctor`)

```powershell
npm run doctor
# Dili komut satırından değiştirmek için:
npm run doctor -- --lang tr
npm run doctor -- --lang en
```

Temiz bir makinede `doctor`, Node.js sürümünü, bağımlılıkları, `tollkeeper.config.json` durumunu, sağlayıcı ikililerini, `.state/provider-versions.json` yeterlilik kayıtlarını, CodexBar'ı, Task Scheduler'ı, uyanık tutmayı, yerel paneli ve `Tollkeeper.exe` durumunu denetleyip her sorun için kesin çözüm komutunu yazar.

### 3. Sağlayıcı Yeterlilik Doğrulaması

Yeterlilik kayıtları makineye özeldir ve `.state/provider-versions.json` altında (gitignored) tutulur. Normal bir Windows PowerShell terminalinde çalıştırın:

```powershell
# Codex (çevrimdışı kontroller + Windows MXC sandbox uygunluğu):
npm start -- updates verify codex
# Veya MXC uygunluk testini doğrudan çalıştırın:
node --disable-warning=ExperimentalWarning scripts/native-sandbox-conformance.ts --profile all

# Claude Code / Antigravity:
npm start -- updates verify claude
npm start -- updates verify antigravity
```

### 4. İlk Çalıştırma (Prova → Canlı → Yama Uygulama)

```powershell
# 1) Modelsiz prova (dahili test fixture):
npm start -- run --project test\fixtures\native-target --goal "Fix the bug that makes the duration tests fail."

# 2) Canlı koşu:
npm start -- run --project C:\Projects\my-site --goal "Add aria-label to the header navigation link." --live

# 3) Doğrulanmış yamayı özgün depoya uygula:
npm start -- apply latest
```

---

## Yerel Web Paneli, TUI Başlatıcı ve Masaüstü Uygulaması (`Tollkeeper.exe`)

```powershell
npm run dashboard   # Tarayıcı tabanlı yerel panel (127.0.0.1, rastgele port, oturum belirteci, CORS kapalı)
npm run ui          # Etkileşimli terminal (TUI) başlatıcısı
```

Windows sistem tepsisi uygulamasını derlemek için (yönetici izni gerekmez):

```powershell
npm run app:build
npm run app:shortcut
```

- Çıktı: `dist-app/Tollkeeper.exe` (yanında `dist-app/i18n/en.json` ve `tr.json` ile).
- Tek örnek (Single instance): Panel zaten çalışıyorsa çift tıklama mevcut paneli açar.
- Sistem tepsisi menüsü: **Paneli Aç**, **Dil** (English / Türkçe), **Sunucuyu Durdur** ve **Çıkış**.
- **İmzasız uygulama (SmartScreen):** İlk açılışta Windows SmartScreen *"Windows kişisel bilgisayarınızı korudu"* uyarısı gösterirse **Ek bilgi → Yine de çalıştır** (*More info → Run anyway*) seçeneğini kullanın.

---

## Çoklu Dil Desteği (i18n)

Varsayılan dil İngilizce (`en`), Türkçe (`tr`) dahildir. Dil seçim önceliği:

1. CLI `--lang <en|tr|auto>`
2. Ortam değişkeni `TOLLKEEPER_LANG`
3. `tollkeeper.config.json` → `"language"` (varsayılan `"auto"`)
4. İşletim sistemi arayüz dili
5. Yedek: `"en"`

Paneldeki **Ayarlar** kartından, **TUI Başlatıcı** menüsünden veya **Tollkeeper.exe** sistem tepsisi menüsünden yeniden başlatma olmadan dil değiştirilebilir. Ajanlara gönderilen istemler (CEO / Worker / Reviewer) ve hata kodları her zaman İngilizce kalır.

---

## CLI Hızlı Başvuru

| Komut | Açıklama |
| --- | --- |
| `npm start -- init [--force]` | CLI'ları otomatik algılar ve `tollkeeper.config.json` oluşturur. |
| `npm run doctor [-- --lang tr\|en]` | Çalışma ortamını, sağlayıcıları ve yeterlilik durumunu denetler. |
| `npm start -- run --project <yol> --goal "<hedef>" [--live]` | Tek görev çalıştırır (`--live` olmadan prova). |
| `--ceo <p> --worker <p> --reviewer <p>` | Rol sağlayıcısı (`auto`, `codex`, `claude`, `antigravity-claude`, `antigravity-gemini` veya `provider/model`). |
| `--verify "<komut>"`, `--protect "<glob>"`, `--fix-baseline`, `--baseline-only` | Özel doğrulama komutu, korumalı yol, başlangıç onarımı veya yalnızca başlangıç denetimi. |
| `npm start -- apply <latest\|runId> [--yes]` | Doğrulanmış teslim yamasını drift denetimiyle uygular. |
| `npm start -- quota` | 5 saatlik ve haftalık kota ve rezerv durumunu gösterir. |
| `npm start -- models [list\|enable\|disable\|add]` | Keşfedilen ve özel model ailelerini yönetir. |
| `npm start -- updates <check\|status\|apply\|verify\|smoke\|repair>` | Sürüm denetimi ve yardımlı güncelleme/doğrulama. |
| `npm start -- queue <add\|list\|remove\|repair\|clear>` | Gece kuyruğunu yönetir (`.state/overnight/queue.json`). |
| `npm start -- overnight [--until HH:MM] [--max-hours N] [--max-items N]` | Gece kuyruğunu sırayla çalıştırır. |
| `npm start -- overnight <install\|uninstall\|status\|report>` | Windows Task Scheduler kurulumu (`/RL LIMITED /IT`, yönetici izni gerekmez) ve sabah özeti. |
| `npm start -- ue5 diagnose --project <yol>` | Windows UE5 C++ `.uproject` ön tanılaması. |

---

## Model Kataloğu ve Sağlayıcı Ekleme

- **Model kataloğu:** `.state/catalog.json` modelleri aile ve efor düzeylerine göre gruplar.
- **Sağlayıcı eklenti arayüzü ve `generic-cli`:** Kendi TypeScript `ProviderPlugin` eklentinizi yazmak veya kod yazmadan MCP destekli herhangi bir CLI'ı JSON manifest ile eklemek için [docs/providers.md](docs/providers.md) belgesine bakın. `providers/` altında varsayılan kapalı iki topluluk örneği sunulur (`gemini-cli.example.json` ve `ollama-local.example.json`).

---

## Gizlilik Dışlamaları (`agentExclude`)

`tollkeeper.config.json` içinde proje yoluna göre dışlanacak desenleri tanımlayın:

```json
"agentExclude": {
  "C:/Projects/my-site": ["src/assets/private-*", "**/*portrait*.png"]
}
```

- Dışlanan görseller (PNG, JPG, JPEG, WebP, AVIF, GIF) ajan kopyasına aynı boyut ve alfa kanalını koruyan nötr gri yer tutucular olarak kopyalanır; diğer dışlanan dosyalar kopyalanmaz.
- Host kendi doğrulama derlemesinde gerçek dosyaları kullanır; dışlanan yola dokunan yama `AGENT_EXCLUDED_PATH` ile reddedilir.

---

## Güvenlik Modeli ve Sınırları

- **Katmanlı koruma:** Tek kullanımlık çalışma kopyası + Windows MXC AppContainer (Codex) veya Host-only MCP araç yüzeyi (Claude / Antigravity / `generic-cli`) + Windows Job Object + hash zincirli grant defteri + Host doğrulaması + drift denetimli `apply`.
- **Sınırlar:**
  - `host-only` sağlayıcıların CLI süreci etrafında OS düzeyinde AppContainer bulunmaz; güvenlik yerleşik araçların kapatılmasına, MCP Host kapı bekçiliğine ve `apply` öncesi diff doğrulamasına dayanır.
  - MXC sandbox testlerini iç içe sandbox içinden çalıştırmayın (`0xc0000142` hatası verir).
  - Güvenlik açığı bildirimi için bkz. [SECURITY.md](SECURITY.md).

---

## Hata Koduna Göre Sorun Giderme

| Hata Kodu | Anlamı ve Çözümü |
| --- | --- |
| `PREFLIGHT_PROVIDER_UNQUALIFIED` | Kurulu CLI sürümü/SHA `.state/provider-versions.json` içinde onaylı değil. `npm start -- updates verify <sağlayıcı>` çalıştırın. |
| `PROVIDER_REQUALIFY_FAILED` | `claude` veya `agy` yama sürümünün otomatik çevrimdışı doğrulaması başarısız oldu. Çıktıdaki eksik bayrağı inceleyin veya `npm start -- updates verify <sağlayıcı>` çalıştırın. |
| `NEEDS_USER_REQUALIFY` | Doğrulama normal kullanıcı terminali gerektiriyor (ör. Codex MXC sandbox). Verilen komutu normal PowerShell'de çalıştırın. |
| `PREFLIGHT_SANDBOX_UNVERIFIED` | Codex MXC uygunluk kaydı eksik veya eski. Normal PowerShell'de `node --disable-warning=ExperimentalWarning scripts/native-sandbox-conformance.ts --profile all` çalıştırın. |
| `0xc0000142` (`STATUS_DLL_INIT_FAILED`) | İç içe Windows AppContainer sandbox. MXC testlerini normal Windows PowerShell'de çalıştırın. |
| `AGENT_EXCLUDED_PATH` | Ajan `agentExclude` kapsamındaki bir yola veya yer tutucuya dokundu. Teslim reddedilir; hedefi daraltın. |
| `HOST_BUILD_TIMEOUT` | Host doğrulama derlemesi `hostBuildTimeoutMs` (varsayılan 600.000 ms) süresini aştı. `report.json` içindeki `outputTail` alanına bakın. |
| `APPLY_DRIFT` | Özgün proje kopya alındıktan sonra değişmiş. Çakışan değişiklikleri inceleyip yeni koşu alın. |
| `WAITING_QUOTA` | Uygun sağlayıcılar rezerv sınırında veya kota okunamadı. `npm start -- quota` ile kontrol edin. |
| `CEO_ESCALATION` | CEO görevin grant kapsamını aştığını veya kullanıcı kararı gerektiğini bildirdi. `report.json` içindeki soruyu inceleyin. |

---

## İlgili Projeler

Çoklu ajan kodlama iş akışlarını ele alan başka açık kaynaklı ve yerel araçlar da vardır:

- **Orkestra:** Paralel kodlama ajanlarını görevler arasında koordine etmeye odaklanan çoklu ajan çalışma alanı.
- **CodeyBox:** Kodlama ajanlarını depolara karşı yalıtılmış konteyner/sandbox içinde çalıştırmaya odaklanan ortam.
- **Vibe Kanban:** Kodlama ajanı görevlerini dal ve worktree'ler üzerinde görsel Kanban panosuyla yöneten araç.
- **Conductor:** Git worktree'leri üzerinde paralel Claude Code / Codex oturumları çalıştıran masaüstü çalışma alanı yöneticisi.
- **Claude Squad:** Birden fazla Claude Code / ajan oturumunu `tmux` + git worktree ile yan yana yöneten terminal aracı.

**Tollkeeper'ın farkı:** Tollkeeper özellikle **Windows yerel MXC AppContainer sandbox'ı** (Codex için), OS sandbox'ı olmayan sağlayıcılar için **host-only MCP kapı bekçiliği** (Claude Code, Antigravity ve `generic-cli`), **özel varlık görsel yer tutucuları** (`agentExclude`), **koşu içi SHA-256 sağlayıcı yeniden doğrulaması**, **drift denetimli yalnızca yama teslimi** ve abonelik kota rezervli **çapraz sağlayıcı CEO / Worker / Reviewer ayrımı** etrafında tasarlanmıştır.

---

## Sık Sorulan Sorular

- **API anahtarı veya token başı ödeme kullanır mı?** Hayır. Yalnız yerel oturumlu abonelik CLI'larınızı kullanır ve ücretli API geri dönüşünü engeller.
- **Kendi açık Claude/Codex terminalimi kapatır mı?** Hayır. Yalnız kendi başlattığı süreçleri Windows Job Object ile sınırlar.
- **macOS veya Linux'ta çalışır mı?** Şu an yalnızca Windows 11 x64 (`os: ["win32"]`) desteklenir.

## Yol Haritası

- Daha fazla topluluk `generic-cli` sağlayıcı manifesti.
- `src/i18n/` altında yeni arayüz dilleri.
- İmzalı Windows başlatıcı sürümleri.

---

## Lisans ve Atıf

**Apache License 2.0** ile lisanslanmıştır — bkz. [LICENSE](LICENSE) ve [NOTICE](NOTICE).
Yeniden dağıtımlar ve türev çalışmalar Apache-2.0 §4 uyarınca **hem `LICENSE` hem de `NOTICE` dosyalarını korumak zorundadır**.
