# WhirlPulse — BTC 4H Scalp Race Bot

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/muse-kien/btc-race-4h-bot/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/muse-kien/btc-race-4h-bot/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

Bot giao dịch cbBTC/USDC trên khung 1 phút cho cuộc thi
[btc-race-4h-20261201-1000](https://make.fun/bounty/btc-race-4h-20261201-1000)
của [make.fun](https://make.fun): đua bot live 4 giờ, vốn giấy 1.000 USDC,
long-only, phí 4 bps + trượt 2 bps + tác động giá theo pool Orca Whirlpool.

## Chiến lược: WhirlPulse

Hai động cơ chạy song song, cùng một vị thế tối đa:

- **CORE (động cơ chính):** EMA-8 cắt lên trên EMA-21 trong khi giá đóng trên
  EMA-50 → mua 600 USDC. Thoát ở +180 bps (TP), −70 bps (SL) hoặc sau
  120 nến, không trailing, không thoát sớm. Vị thế được chốt dần theo từng
  tranche 105 USDC ở +90 / +150 bps, nên một lệnh CORE cho tối đa 4 lệnh
  khớp (mua + 3 bán).
- **CADENCE (giữ nhịp):** các lệnh 105 USDC, TP +50 / SL −35 / giữ tối đa
  14 nến, khi RSI-9 cắt lên 55 trong xu hướng tăng, khi giá pullback về
  EMA-8, khi RSI quá bán và có lực mua trở lại, hoặc khi xu hướng tăng tiếp
  diễn trong lúc cần bắt kịp nhịp.
- **CATCH-UP (bắt kịp):** khi số lệnh khớp đang tụt sau nhịp cần thiết, các
  lệnh 105 USDC, TP +40 / SL −30 / giữ tối đa 10 nến, để chắc chắn đạt
  ngưỡng 20 lệnh khớp trong 240 nến của cửa sổ đua.

Bảo vệ vốn: ngắt mềm khi lỗ −1,25%, phòng thủ −2,25%, dừng hẳn −3,25%
(tính trên equity); nghỉ 1 nến sau mỗi lệnh chạm SL; không giao dịch khi
thị trường chết (ATR < 2,0 bps); không mở lệnh mới trong 5 phút cuối cửa
sổ; bắt buộc đóng vị thế trong 2 phút cuối.

Bot hoàn toàn xác định (deterministic): không dùng đồng hồ, không dùng
số ngẫu nhiên không gieo hạt; mọi quyết định chỉ dựa trên các nến đã nhận
và cấu hình cố định.

## Kết quả backtest — cửa sổ dev 24h (1.440 nến, 30/11 → 01/12/2026)

Chạy bằng `grade-local` chính thức của kit (`--driver process`, bot chạy
2 lần, action log khớp byte-for-byte):

| Chỉ số | Giá trị |
|---|---|
| PnL ròng | **+$5,18** (vượt cổng dev: phải > $0) |
| Round trips | 47 (15 thắng, tỉ lệ thắng 31,9%) |
| Lệnh khớp (filled orders) | 97 |
| Sharpe | 11,03 (năm hoá; 0,0152 mỗi nến) |
| Max drawdown | −0,98% (giới hạn 25%) |
| Lệnh bị từ chối | 0 |
| Tính xác định | IDENTICAL — 2 lần chạy cho log khớp giống hệt |

Kiểm tra độ bền: 21/21 cửa sổ 4 giờ trượt đều đạt ≥ 20 lệnh khớp
(20–22 lệnh). PnL vẫn dương khi phí/trượt tăng thêm 4 bps mỗi vòng;
dao động ±15% ở TP/SL của CORE và CADENCE vẫn cho PnL dương; vùng lân
cận EMA-21 (20–22) cho kết quả gần như giống hệt.

## Chạy

```sh
node main.ts   # Node 22, chỉ dùng thư viện chuẩn + vendor/makefun-bars.ts
```

Bot nói giao thức `agent-fun/bars-replay/v1` qua stdin/stdout (hello →
batch → reply, một reply mỗi batch). Mọi logic giao dịch nằm trong
`strategy.ts`; `main.ts` chỉ chuyển đổi giữa giao thức và chiến lược.

## Tệp

- `main.ts` — adapter giao thức bars-replay/v1.
- `strategy.ts` — chiến lược WhirlPulse (EMA, RSI, ATR, pace governor).
- `vendor/makefun-bars.ts` — SDK shim của kit, giữ nguyên từng byte.
- `LICENSE` — MIT.

## Giấy phép

MIT — xem `LICENSE`.
