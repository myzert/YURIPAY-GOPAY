# YURIPAY

<p align="center">
  <img src="https://raw.githubusercontent.com/myzert/yuripay/main/public/images/thank-you.webp" alt="YuriPay Banner" width="160" style="border-radius: 20px; box-shadow: 0 10px 25px rgba(0,0,0,0.15);" />
</p>

<p align="center">
  <strong>Enterprise Self-Hosted Dynamic QRIS Payment Gateway for GoBiz Merchants</strong><br>
  <em>Stateful High-Performance • Dual-Port Isolation • Midtrans SHA-512 Webhook • Idempotent • OpenAPI 3.0</em>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/YURIPAY-by%20myzert-0284c7?style=for-the-badge&logo=shield" alt="YuriPay by myzert" />
  <img src="https://img.shields.io/badge/QRIS-Bank%20Indonesia%20Standard-red?style=for-the-badge" alt="QRIS Standard" />
  <img src="https://img.shields.io/badge/Runtime-Stateful%20Only%20(VPS%20%7C%20cPanel%20%7C%20Docker)-success?style=for-the-badge" alt="Stateful Only" />
  <img src="https://img.shields.io/badge/Serverless-STRICTLY%20UNSUPPORTED-critical?style=for-the-badge" alt="No Serverless" />
  <img src="https://img.shields.io/badge/License-ISC-blue?style=for-the-badge" alt="ISC License" />
</p>

## ⚖️ PERNYATAAN PENOLAKAN & KEPATUHAN HUKUM (LEGAL DISCLAIMER)

> [!IMPORTANT]
> **PEMBERITAHUAN RESMI HUKUM:**
> 1. **Proyek Komunitas Mandiri (Unofficial Project)**: **YURIPAY** adalah perangkat lunak sumber terbuka (*open source*) independen yang dikembangkan oleh **myzert** untuk tujuan penelitian, edukasi, dan integrasi kasir mandiri (*self-hosted gateway*). Perangkat lunak ini **TIDAK berafiliasi, didukung, disponsori, atau disetujui secara resmi oleh PT GoTo Gojek Tokopedia Tbk (Gojek / GoPay / GoBiz), Bank Indonesia, maupun Asosiasi Sistem Pembayaran Indonesia (ASPI)**.
> 2. **Kepatuhan Pedagang (Merchant Compliance)**: Seluruh penggunaan API GoBiz dan pemrosesan dana operasional adalah tanggung jawab mutlak masing-masing pedagang (*merchant*) pemilik akun. Pengguna wajib mematuhi Syarat & Ketentuan Layanan GoBiz dan peraturan Bank Indonesia mengenai transaksi pembayaran QRIS (PADG No. 21/18/PADG/2019).
> 3. **Tanpa Jaminan (No Warranty)**: Perangkat lunak ini disediakan di bawah lisensi terbuka [ISC License](LICENSE) "sebagaimana adanya" (*as-is*) tanpa jaminan dalam bentuk apa pun, dan penulis dibebaskan dari segala bentuk tuntutan ganti rugi atau liabilitas operasional.

## 📑 Daftar Isi
1. [Alur Pembayaran dan Validasi](#alur-pembayaran-dan-validasi)
2. [Persiapan](#persiapan)
3. [Deployment](#deployment)
4. [Fitur Utama Enterprise](#fitur-utama-enterprise)
5. [Arsitektur Keamanan Dual-Port](#arsitektur-keamanan-dual-port)
6. [Konfigurasi Environment (.env)](#konfigurasi-environment-env)
7. [Spesifikasi API & Integrasi Midtrans](#-spesifikasi-api--integrasi-midtrans)
8. [Dokumentasi Swagger UI](#-dokumentasi-swagger-ui)
9. [Pertanyaan Umum (FAQ)](#-pertanyaan-umum-faq)
10. [Kontribusi & Komunitas](#-kontribusi--komunitas)
11. [Kebijakan Keamanan](#-kebijakan-keamanan)
12. [Lisensi & Hak Cipta](#-lisensi--hak-cipta)

## Alur Pembayaran dan Validasi

**YURIPAY** menjembatani akun merchant **GoBiz/GoFood** reguler menjadi payment gateway mandiri (*self-hosted*) yang mampu memproses tagihan secara otomatis dalam hitungan detik tanpa biaya potongan gateway pihak ketiga (0% gateway fee).

<img src="assets/flow.png" alt="YuriPay Flow Diagram" width="100%" style="border-radius: 20px; box-shadow: 0 10px 25px rgba(0,0,0,0.15); max-height: 300px;" />

## Persiapan

Sebelum memulai penggunaan **YURIPAY**, pastikan Anda telah memenuhi persyaratan berikut:

1. Memiliki akun merchant **Gopay/GoBiz/GoFood** yang aktif dan terverifikasi.
2. Memiliki VPS/cPanel/Web Hosting yang dapat menjalankan operasi statefull secara terus-menerus.
3. [Node.js LTS](https://nodejs.org/en/download/) versi 22.x terpasang di server.

## Deployment

### Deployment pada umumnya

1. Clone repositori ini ke server Anda:
```bash
git clone https://github.com/myzert/YURIPAY-GOPAY.git yuripay
```

2. Masuk ke direktori proyek:
```bash
cd yuripay
```

3. Install dependensi Node.js:
```bash
npm install --production
```

4. Salin dan atur file `.env` sesuai kebutuhan Anda:
```bash
cp .env.example .env
# nano .env
```

5. Jalankan otentikasi akun merchant dan ikuti prosesnya:
```bash
npm run login # Sesi login akan disimpan di file .GOPAY_SESI_JANGAN_DIHAPUS.json
```

6. Jalankan server:
```bash
npm start
```

---

Untuk menjalankan server development, jalankan:
```bash
npm run dev
```

### Deployment pada cPanel Web Hosting (Setup Node.js App)

Banyak merchant menggunakan hosting cPanel dengan fitur CloudLinux Node.js Selector. Berikut panduan konfigurasinya:

1. **Masuk ke cPanel** &rarr; Buka menu **Setup Node.js App**.
2. Klik tombol **Create Application**:
   - **Node.js version**: Pilih versi `22.x`.
   - **Application mode**: Pilih `Production`.
   - **Application root**: Isi nama folder, misalnya `yuripay`.
   - **Application startup file**: Isi `server.js`.
3. Unggah seluruh berkas proyek YuriPay ke folder `yuripay` (kecuali folder `node_modules`).
4. Klik **Run NPM Install** pada panel cPanel atau jalankan via Terminal cPanel:
   ```bash
   npm install --production
   ```
5. Buka Terminal cPanel, masuk ke folder aplikasi dan jalankan otentikasi GoBiz:
   ```bash
   cd yuripay
   npm run login
   ```
6. Tambahkan konfigurasi environment pada bagian **Environment Variables** di menu cPanel atau simpan file `.env`.
7. Klik **Restart Application**. Layanan YuriPay Anda kini aktif secara stateful di cPanel!

### Deployment pada Docker

```bash
# Build dan jalankan container di latar belakang
docker compose up -d --build

# Periksa status container
docker compose ps

# Membaca log transaksi realtime
docker compose logs -f
```

<details>
  <summary>Advance deployment</summary>
  <br>

### Deployment di Linux VPS (Ubuntu / Debian) dengan PM2 & Nginx

1. **Pasang Dependensi Sistem**:
```bash
sudo apt update && sudo apt install -y nodejs npm git build-essential sqlite3
sudo npm install -g pm2
```

2. **Kloning Repositori**:
```bash
git clone github.com/myzert/YURIPAY-GOPAY.git yuripay
cd yuripay
npm install --production
cp .env.example .env
```

3. **Login GoBiz**:
```bash
npm run login
```

4. **Jalankan via PM2**:
```bash
pm2 start ecosystem.config.js
pm2 save
pm2 startup
```

5. **Konfigurasi Reverse Proxy Nginx (Opsional)**:
```nginx
server {
    server_name bayar.tokosaya.com;

    location / {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_cache_bypass $http_upgrade;
    }
}
```
</details>

## Fitur Utama Enterprise

### 1. 🧮 Algoritma Offset Kode Unik Presisi (+1 Perak)
- **Pembelian Mikro (Rp 50 s/d < Rp 1.000)**: Dikenakan offset tetap **+Rp 1 perak** (contoh: Rp 50 &rarr; Rp 51, Rp 500 &rarr; Rp 501, Rp 75 &rarr; Rp 76) agar sangat hemat dan tepat.
- **Pembelian Standar (Rp 1.000 ke atas)**: Offset dinamis acak antara **1 s/d 199 perak** (**maksimal tidak lebih dari 200 perak**).
- **Anti-Tabrakan Otomatis (*Collision Prevention*)**: Apabila ada transaksi gantung pada nominal yang sama, sistem secara cerdas menggeser offset (+2, +3, dst.) sehingga mutasi transfer tidak akan pernah tertukar antar pembeli.

### 2. 🎭 Dual Success Celebration Theme (Default & Anime)
Merchant dan pelanggan dapat memilih gaya perayaan pembayaran sesuai kebutuhan bisnis:
- **Mode Default (Corporate Fintech)**:
  - Tampilan struk formal profesional bergaya Stripe / Apple Pay.
  - Efek audio *Fintech Chime* elegan yang disintesis secara murni via **Web Audio API** (tanpa ketergantungan file eksternal, latensi nol).
  - Konfeti perayaan halus tanpa pop-up anime.
- **Mode Anime (Playful Store)**:
  - Pop-up modal karakter Marin Kitagawa dengan animasi selebrasi.
  - Efek suara audio *"Cute Arigato"*.
  - Konfeti warna-warni (*Canvas Confetti*).
- **Fleksibilitas Konfigurasi**:
  - Diatur global via `.env` (`DEFAULT_SUCCESS_THEME="anime"` atau `"default"`).
  - Diatur per transaksi via REST API (`success_theme: "default"` atau `"anime"`).
  - Dilengkapi tombol toggle interaktif di bilah navigasi checkout.

### 3. 🖼️ Kustomisasi Logo & Identitas Brand
- Mendukung logo custom merchant melalui variabel `STORE_LOGO_URL` di file `.env`.
- Jika dikosongkan, YuriPay otomatis menggunakan ikon lencana perisai SVG berkualitas tinggi.
- Terintegrasi penuh pada halaman **Kasir Admin**, **Customer Checkout**, dan **Login Admin**.

### 4. 🛡️ Idempotensi Transaksi Penuh
- Pembeli yang me-refresh browser atau mengalami gangguan koneksi tidak akan membuat tagihan baru.
- Sistem mengikat transaksi berdasarkan `order_id` yang sama, menjaga integritas mutasi GoPay.
- Batas akses replay `order_id`:
  - `order_id` terikat permanen ke pemilik pertamanya. Pemilik lain (Public Key berbeda, atau Secret Key vs Public Key) akan mendapat `409 ORDER_ID_CONFLICT`, begitu juga jika nominal atau `webhook_url` berbeda.
  - **Public Key** hanya mendapat kembali tagihan miliknya sendiri yang masih `PENDING`. Tagihan `PAID`/`EXPIRED` tidak diberikan lewat replay Public Key (`409`). Cek status lewat `payment_id`. Public Key bersifat publik, jadi gunakan `order_id` acak yang sulit ditebak.
  - Data lama yang belum punya `auth_scope` dan tidak punya `webhook_url` ditandai `legacy:unknown`. Data ini hanya bisa diklaim merchant (Secret Key / sesi admin), dan klaim dengan Public Key selalu ditolak.

### 5. 🕶️ Stealth Auto-Redirect Port Pembayaran (Anti-Probe & Bot Scanner)
- Demi keamanan operasional dari pemindaian bot, web crawler, atau pihak tidak bertanggung jawab, akses langsung ke root port pembayaran publik (`http://localhost:3001/` atau rute acak) **otomatis dialihkan (302 Redirect)** ke `https://www.google.com` atau repository GitHub resmi `https://github.com/myzert/yuripay`.
- Hanya pelanggan yang memiliki link resmi tagihan (`/pay/YURI-XXXXXX`) yang dapat mengakses halaman checkout.
- URL pengalihan ini dapat dikonfigurasi melalui variabel `PAYMENT_ROOT_REDIRECT_URL` di file `.env`.
- Pengiriman parameter `order_id` yang sama akan mengembalikan data pembayaran yang ada secara konsisten.
- Halaman `/pay/:id` yang sudah berstatus `PAID` akan **tetap berstatus LUNAS** saat di-refresh atau dibuka kembali di kemudian hari.

### 5. 🚀 Tautan Pengalihan Otomatis (OP Redirect ala Midtrans)
Setelah pembayaran lunas, pelanggan otomatis dialihkan ke `redirect_url` dengan parameter status lengkap:
```
https://tokosaya.com/finish?order_id=INV-9901&status_code=200&transaction_status=settlement&payment_type=qris&gross_amount=10001.00&payment_id=YURI-AB12CD&transaction_id=TX-892182
```

### 6. 🔔 Webhook HTTP POST 100% Identik Midtrans
- Format notifikasi dan kalkulasi signature identik dengan standar Midtrans:
  $$\text{signature\_key} = \text{SHA512}(\text{order\_id} + \text{status\_code} + \text{gross\_amount} + \text{ServerKey})$$
- Kompatibel langsung dengan modul penerima notifikasi Midtrans pada berbagai framework web.

## Arsitektur Keamanan Dual-Port

YuriPay memisahkan lalu lintas jaringan menjadi dua zona keamanan terisolasi:

```
                            ┌────────────────────────┐
                            │    LALU LINTAS WEB     │
                            └───────────┬────────────┘
                                        │
             ┌──────────────────────────┴──────────────────────────┐
             │                                                     │
     [PORT 3000] INTERNAL                                  [PORT 3001] PUBLIK
┌────────────────────────────┐                        ┌────────────────────────────┐
│ 📊 Dashboard Kasir & Admin │                        │ 💳 Customer Checkout       │
│ 🔐 Login Email & Password  │                        │ 🌐 Public Create Payment   │
│ 📜 Log Mutasi GoBiz        │                        │ ⚡ Public Status Poller    │
│ 🔒 Isolated Admin API      │                        │ 🚫 Zero Access ke Token    │
│ 🛠️ Webhook Inspector       │                        │ 🚫 Tanpa Middleware Sesi   │
└────────────────────────────┘                        └────────────────────────────┘
```

## Konfigurasi Environment (.env)

| Variabel | Tipe | Wajib | Contoh / Default | Deskripsi |
| :--- | :--- | :--- | :--- | :--- |
| `DASHBOARD_PORT` | Integer | Ya | `3000` | Port listen internal dashboard kasir, admin, dan verifikasi mutasi. |
| `PAYMENT_PORT` | Integer | Ya | `3001` | Port listen publik untuk checkout pelanggan (`/pay/:id`). |
| `PAYMENT_BASE_URL` | String | Ya | `https://pay.domainanda.com` | URL domain publik checkout gateway (mencegah Host header injection). |
| `DASHBOARD_BASE_URL` | String | Ya | `https://admin.domainanda.com` | URL domain internal admin dashboard. |
| `PAYMENT_ROOT_REDIRECT_URL` | String | Ya | `https://tokosaya.com` | URL pengalihan root port publik untuk proteksi anti-scanner. |
| `TRUST_PROXY` | Boolean | Tidak | `false` | Set `true` **hanya** jika berjalan di belakang reverse proxy (Nginx/Cloudflare) agar rate limiter membaca IP klien asli. |
| `STORE_NAME` | String | Ya | `YuriDev` | Nama toko merchant yang tertera pada invoice. |
| `APP_NAME` | String | Ya | `YURIPAY by myzert` | Nama resmi aplikasi payment gateway. |
| `STORE_LOGO_URL` | String | Tidak | `https://tokosaya.com/logo.png` | URL / path gambar logo kustom merchant. |
| `DEFAULT_SUCCESS_THEME`| String | Ya | `anime` | Tema default pembayaran: `anime` atau `default`. |
| `API_PUBLIC_KEY` | String | Ya | `pk_live_<random_hex>` | Kunci publik klien (minimal 16 karakter, bukan nilai contoh). |
| `API_SECRET_KEY` | String | Ya | `sk_live_<random_hex>` | Kunci rahasia server untuk backend & signature webhook (minimal 16 karakter, bukan nilai contoh). |
| `API_KEY` | String | Ya | `sk_live_<random_hex>` | Kunci server rahasia untuk kalkulasi signature SHA-512 (kompatibilitas legacy). |
| `ADMIN_EMAIL` | String | Ya | `admin@example.com` | Email login panel kontrol kasir. |
| `ADMIN_PASSWORD` | String | Ya | `your_secure_password` | Kata sandi login panel kontrol kasir. |
| `SESSION_SECRET` | String | Ya | `random_secret_hash` | Kunci enkripsi cookie sesi Express. |
| `GOPAY_MERCHANT_ID` | String | Tidak | `G123456789` | Override ID Merchant GoBiz. Jika kosong, diambil otomatis dari sesi login GoBiz (`npm run login`). Tidak ada lagi nilai default bawaan. |
| `GOPAY_AMOUNT_UNIT` | String | Tidak | `cents` | Satuan nominal yang dikembalikan API mutasi GoBiz: `cents` (Rp 1.099 → `109900`) atau `rupiah` (Rp 1.099 → `1099`). Hanya satu satuan yang dicocokkan. |
| `PAYMENT_POLL_INTERVAL_MS` | Integer | Tidak | `5000` | Interval verifikator latar belakang yang mengecek semua tagihan `PENDING`. |
| `PAYMENT_STATUS_CACHE_MS` | Integer | Tidak | `2000` | Polling status publik (halaman checkout) boleh memakai daftar mutasi GoBiz yang diambil paling lama sekian milidetik lalu, sehingga jumlah panggilan ke GoBiz tidak bertambah mengikuti jumlah pelanggan. `0` = selalu ambil baru. |
| `AMOUNT_REUSE_COOLDOWN_MINUTES` | Number | Tidak | `10` | Nominal tagihan yang `EXPIRED` tidak dipakai lagi selama sekian menit. QR lama masih bisa dibayar, dan pembayaran telat itu tidak bisa dibedakan dari tagihan baru bernominal sama. `0` = nonaktif. |
| `ALLOW_PRIVATE_WEBHOOKS` | Boolean | Tidak | `false` | Set `true` **hanya** untuk development agar `webhook_url` boleh mengarah ke `localhost`/IP privat. |
| `QRIS_STATIC` | String | Ya | `000201010211...63042A62` | String QRIS Statis resmi dari aplikasi GoBiz. |
| `MIN_NOMINAL` | Integer | Ya | `50` | Batas pembayaran minimum (Rupiah). |
| `TRANSACTION_TIMEOUT_MINUTES` | Integer | Ya | `10` | Batas waktu berlakunya QRIS (menit). |

## 🔌 Spesifikasi API & Integrasi Midtrans

### 1. Membuat Tagihan Pembayaran (Create Payment)

- **URL**: `POST /api/create-payment` (Port 3001 atau Port 3000)
- **Headers**: `Content-Type: application/json`, `x-api-key: <Secret Key / Public Key>`

> [!IMPORTANT]
> **Public Key** (`pk_live_...`) boleh dipakai di frontend, tetapi **tidak bisa** mengatur `webhook_url` maupun `use_unique_code: false` (HTTP 403). Buat tagihan yang membutuhkan webhook dari backend Anda menggunakan **Secret Key**.
> `order_id` terikat permanen ke pemilik pertamanya: `order_id` yang dibuat dengan Secret Key tidak bisa dibuat ulang dengan Public Key, termasuk setelah kedaluwarsa.

#### Payload Request:
```json
{
  "amount": 10000,
  "order_id": "INV-20261026-001",
  "custom_name": "Langganan Premium 1 Bulan",
  "redirect_url": "https://tokosaya.com/finish",
  "webhook_url": "https://tokosaya.com/api/midtrans-webhook",
  "success_theme": "default",
  "use_unique_code": true
}
```

#### Payload Response (HTTP 200):
```json
{
  "success": true,
  "data": {
    "payment_id": "YURI-X89KLA2",
    "order_id": "INV-20261026-001",
    "amount": 10087,
    "custom_name": "Langganan Premium 1 Bulan",
    "payment_url": "http://localhost:3001/pay/YURI-X89KLA2",
    "qr_image": "data:image/png;base64,iVBORw0KGgo...",
    "status": "PENDING",
    "success_theme": "default",
    "redirect_url": "https://tokosaya.com/finish",
    "webhook_url": "https://tokosaya.com/api/midtrans-webhook",
    "created_at": "2026-10-26T08:00:00.000Z",
    "expires_at": "2026-10-26T08:10:00.000Z",
    "paid_at": null
  }
}
```

### 2. Notifikasi Webhook HTTP POST (Midtrans Identical)

Saat pembayaran sukses terverifikasi, YuriPay mengirimkan HTTP POST dengan payload berikut.
Pengecekan dilakukan oleh verifikator latar belakang, sehingga webhook tetap terkirim walaupun pelanggan menutup halaman checkout.

Setiap request membawa header **`X-YuriPay-Signature`** = `HMAC-SHA512(raw_body, API_SECRET_KEY)` dalam hex. Tanda tangan ini mencakup **seluruh body** (termasuk `transaction_status`). Field `signature_key` tetap disertakan untuk kompatibilitas Midtrans, tetapi **tidak** mencakup `transaction_status` dan rawan ambiguitas penggabungan string — jangan jadikan satu-satunya verifikasi.

**Pengiriman ulang.** Notifikasi dikirim *at-least-once*. Jika server Anda tidak menjawab `2xx`, notifikasi tetap tersimpan di database YuriPay dan dicoba lagi setelah 1 menit, 5 menit, 15 menit, 1 jam, 3 jam, 6 jam, lalu 12 jam, termasuk setelah YuriPay di-restart. Karena itu notifikasi yang sama bisa tiba lebih dari sekali: perlakukan notifikasi berulang untuk `order_id` dan `transaction_status` yang sama sebagai *no-op*.

```json
{
  "transaction_time": "2026-10-26 15:05:22",
  "transaction_status": "settlement",
  "transaction_id": "TX-99812401",
  "status_message": "YuriPay payment settlement successfully verified",
  "status_code": "200",
  "signature_key": "d7a8f9c1b2e3456789abcdef...",
  "payment_type": "qris",
  "order_id": "INV-20261026-001",
  "merchant_id": "G123456789",
  "gross_amount": "10087.00",
  "currency": "IDR",
  "fraud_status": "accept"
}
```

#### Verifikasi Webhook di PHP (Laravel / Native):
```php
<?php
$rawPayload = file_get_contents('php://input');
$serverKey = getenv('API_SECRET_KEY'); // Secret Key dari dashboard YuriPay (jangan hardcoded)

// 1. Verifikasi HMAC atas raw body (mencakup seluruh field, termasuk transaction_status)
$expected = hash_hmac('sha512', $rawPayload, $serverKey);
$received = $_SERVER['HTTP_X_YURIPAY_SIGNATURE'] ?? '';
if (!hash_equals($expected, $received)) {
    http_response_code(403);
    exit('Invalid signature');
}

$notification = json_decode($rawPayload, true);

// 2. Cocokkan dengan order di database Anda sendiri
$order = findOrder($notification['order_id']); // implementasi Anda
if (!$order || (int) round((float) $notification['gross_amount']) !== (int) $order->total_amount) {
    http_response_code(400);
    exit('Order / amount mismatch');
}

if ($notification['transaction_status'] === 'settlement' && $notification['status_code'] === '200') {
    // Pembayaran Berhasil! Berikan produk/layanan ke pengguna (idempoten).
}
http_response_code(200);
echo json_encode(['status' => 'OK']);
```

#### Verifikasi Webhook di Node.js (Express):
```javascript
const crypto = require('crypto');

// Gunakan raw body: tanda tangan dihitung atas byte yang persis dikirim
app.post('/api/midtrans-webhook', express.raw({ type: 'application/json' }), async (req, res) => {
    const serverKey = process.env.API_SECRET_KEY;
    if (!serverKey) return res.status(500).json({ status: 'ERROR', message: 'API_SECRET_KEY not configured' });

    const expected = crypto.createHmac('sha512', serverKey).update(req.body).digest('hex');
    const received = String(req.get('X-YuriPay-Signature') || '');
    if (received.length !== expected.length ||
        !crypto.timingSafeEqual(Buffer.from(received), Buffer.from(expected))) {
        return res.status(403).json({ error: 'Signature Mismatch' });
    }

    const { order_id, status_code, gross_amount, transaction_status } = JSON.parse(req.body.toString('utf8'));

    // Selalu cocokkan dengan data order milik Anda sendiri
    const order = await findOrder(order_id); // implementasi Anda
    if (!order || Math.round(Number(gross_amount)) !== order.totalAmount) {
        return res.status(400).json({ error: 'Order / amount mismatch' });
    }

    if (transaction_status === 'settlement' && status_code === '200') {
        console.log(`[PAID] Tagihan ${order_id} lunas terverifikasi!`);
    }
    return res.status(200).json({ status: 'OK' });
});
```

## 📖 Dokumentasi OpenAPI 3.0 (Swagger)

Demi menjaga keamanan dan mencegah risiko celah pemindaian otomatis (*endpoint reconnaissance & vulnerability scanning*) pada port server produksi, dokumentasi Swagger UI **tidak lagi disajikan langsung di root aplikasi/port backend**.

Sebagai gantinya, dokumentasi API telah diisolasi secara mandiri ke dalam berkas statis (*static standalone*):
- **Antarmuka Interaktif Swagger UI**: Buka berkas [docs/index.html](docs/index.html) langsung di browser Anda atau host secara terpisah (misal via GitHub Pages atau static server).
- **Spesifikasi Lengkap OpenAPI 3.0**: Berkas [docs/swagger.json](docs/swagger.json) yang dapat diimpor langsung ke Postman, Insomnia, atau Swagger Editor.

## ❓ Pertanyaan Umum (FAQ)

<details>
<summary><strong>1. Mengapa YuriPay tidak dapat di-deploy di Vercel?</strong></summary>
<p>Vercel menggunakan arsitektur serverless function yang membekukan (freeze) container seketika setelah respons HTTP selesai dikirim. Akibatnya, background polling daemon yang bertugas memeriksa mutasi GoPay akan mati seketika. Selain itu, filesystem serverless bersifat sementara (ephemeral), sehingga file database SQLite dan token sesi akan terhapus secara acak.</p>
</details>

<details>
<summary><strong>2. Berapa lama token sesi GoBiz bertahan dan apakah perlu login berulang kali?</strong></summary>
<p>Token sesi GoBiz bertahan hingga 30 hari. YuriPay memiliki fitur <em>auto-refresh token</em> yang secara otomatis memperbarui token akses di latar belakang sebelum masa berlakunya habis. Login ulang (<code>npm run login</code>) hanya diperlukan jika Anda sengaja melakukan logout dari aplikasi ponsel GoBiz.</p>
</details>

<details>
<summary><strong>3. Di mana letak string QRIS_STATIC toko saya?</strong></summary>
<p>Buka aplikasi <strong>GoBiz</strong> di ponsel Anda &rarr; Pilih menu <strong>Lainnya / QRIS</strong> &rarr; Tampilkan QR Toko Anda &rarr; Scan gambar QR tersebut menggunakan pemindai QR biasa (misal Google Lens). Teks string panjang yang diawali <code>000201010211...6304XXXX</code> adalah kode QRIS Statis Anda.</p>
</details>

<details>
<summary><strong>4. Mengapa nominal pembayaran bertambah Rp 1 perak?</strong></summary>
<p>Penambahan Rp 1 perak adalah kode unik verifikasi otomatis. Karena sistem QRIS menerima transfer dari berbagai aplikasi perbankan nasional tanpa identitas nama pengirim yang seragam, kode unik ini menjadi acuan mutlak bagi sistem untuk mencocokkan pembayaran dengan pesanan pelanggan secara 100% presisi.</p>
</details>

## 🤝 Kontribusi & Komunitas

YuriPay adalah proyek independen yang dibangun dan dirawat bersama oleh komunitas open-source. Siapa pun dipersilakan untuk ikut berkontribusi!

<p align="center">
  <a href="https://github.com/myzert/YURIPAY-GOPAY/graphs/contributors">
    <img src="https://contrib.rocks/image?repo=myzert/YURIPAY-GOPAY" alt="Kontributor YuriPay" style="border-radius: 12px; max-width: 100%;" />
  </a>
</p>

- **[Panduan Kontribusi (CONTRIBUTING.md)](CONTRIBUTING.md)**: Alur kerja fork, standar kode, tata kelola git, dan pengajuan Pull Request.
- **[Daftar Kontributor (CONTRIBUTORS.md)](CONTRIBUTORS.md)**: Lihat seluruh kontributor yang telah berpartisipasi dan panduan menambahkan profil Anda.

> [!TIP]
> **⭐ Jangan lupa kasih Star (Bintang) yah!**  
> Dukungan satu bintang di pojok kanan atas repositori GitHub ini sangat berarti untuk memotivasi para kontributor dan membantu proyek ini dikenal lebih luas oleh komunitas developer serta merchant Indonesia.

## 🛡️ Kebijakan Keamanan

Keamanan transaksi dan perlindungan data merchant adalah prioritas utama kami. Untuk rincian versi yang didukung dan tata cara pelaporan celah kerentanan secara bertanggung jawab (*responsible disclosure*), silakan baca **[SECURITY.md](SECURITY.md)**.

## 📄 Lisensi & Hak Cipta

Perangkat lunak ini dilisensikan di bawah lisensi terbuka resmi **[ISC License](LICENSE)**.

```
ISC License

Copyright (c) 2026 myzert (YuriDev)

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

<p align="center">
  Dikembangkan dengan dedikasi untuk ekosistem open-source Indonesia oleh <strong>myzert (YuriDev)</strong>.
</p>
