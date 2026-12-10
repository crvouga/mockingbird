# FirstPromoter API v2 (Mockingbird subset) — operation support

Generated from `openapi.yaml`; do not edit by hand.

- operations in spec: **27**
- supported by the emulator: **26**
- parity enabled: **19**

| operationId | route | emulator | parity | notes |
| --- | --- | --- | --- | --- |
| `TrackSignup` | `POST /v2/track/signup` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ListPromoters` | `GET /v2/company/promoters` | ✅ supported | ✅ |  |
| `CreatePromoter` | `POST /v2/company/promoters` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ArchivePromoters` | `POST /v2/company/promoters/archive` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `GetPromoter` | `GET /v2/company/promoters/{id}` | ✅ supported | ✅ | `find_by=promo_code` matches case-insensitively: best guess from a reporter's live observation (#970), not in the vendor docs and not oracle-verified by us. |
| `UpdatePromoter` | `PUT /v2/company/promoters/{id}` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `IframeLogin` | `POST /v2/promoters/iframe_login` | ✅ supported | ✅ |  |
| `ListReferrals` | `GET /v2/company/referrals` | ✅ supported | ✅ |  |
| `GetReferral` | `GET /v2/company/referrals/{id}` | ✅ supported | ✅ |  |
| `ListCommissions` | `GET /v2/company/commissions` | ✅ supported | ✅ |  |
| `FulfillCommissions` | `POST /v2/company/commissions/mark_fulfilled` | ✅ supported | ⚠️ unsafe (opt-in) | Changed commissions emit commission.updated. Best guess, not oracle-verified (see README). |
| `DestroyCommissions` | `DELETE /v2/company/commissions/destroy` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `UpdateCommission` | `PUT /v2/company/commissions/{id}` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ListBatchProcesses` | `GET /v2/company/batch_processes` | ✅ supported | ✅ |  |
| `BatchProcessProgress` | `GET /v2/company/batch_processes/progress` | ✅ supported | ✅ |  |
| `GetBatchProcess` | `GET /v2/company/batch_processes/{id}` | ✅ supported | ✅ |  |
| `TrackSale` | `POST /v2/track/sale` | ✅ supported | ⚠️ unsafe (opt-in) | Emits commission.created then commission.updated for auto-approval. Best guess, not oracle-verified (see README). |
| `ListCampaigns` | `GET /v2/company/campaigns` | ✅ supported | ✅ | Best guess from the vendor docs, not oracle-verified (see README). |
| `ListRewards` | `GET /v2/company/rewards` | ✅ supported | ✅ | Best guess from the vendor docs, not oracle-verified (see README). |
| `V1ListPromoters` | `GET /v1/promoters/list` | ✅ supported | ❌ disabled | Best guess from the vendor docs, not oracle-verified (see README). |
| `V1ShowPromoter` | `GET /v1/promoters/show` | ✅ supported | ❌ disabled | Best guess from the vendor docs, not oracle-verified (see README). |
| `V1CreatePromoter` | `POST /v1/promoters/create` | ✅ supported | ❌ disabled | Best guess from the vendor docs, not oracle-verified (see README). |
| `V1UpdatePromoter` | `PUT /v1/promoters/update` | ✅ supported | ❌ disabled | Best guess from the vendor docs, not oracle-verified (see README). |
| `V1DeletePromoter` | `DELETE /v1/promoters/delete` | ✅ supported | ❌ disabled | Best guess from the vendor docs, not oracle-verified (see README). |
| `V1IframeLogin` | `POST /v1/promoters/iframe_login` | ❌ unsupported | — | Undocumented in the vendor's v1 API reference; use the v2 iframe_login. |
| `V1TrackSignup` | `POST /v1/track/signup` | ✅ supported | ❌ disabled | Best guess from the vendor docs, not oracle-verified (see README). |
| `V1CampaignsReport` | `GET /v1/reports/campaigns` | ✅ supported | ❌ disabled | Best guess from the vendor docs, not oracle-verified (see README). |
