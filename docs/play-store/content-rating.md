# Content rating, target audience, and the financial-features declaration

Everything below is written to be copied into Play Console questionnaires. Where an answer depends
on a decision you have to make yourself, it is called out instead of guessed.

---

## 1. Target audience and content

| Question | Answer |
|---|---|
| Target age group | **18 and over** |
| Is the app designed for children? | **No** |
| Could the app unintentionally appeal to children? | **No** — the content is charts, order tickets, and market data |
| Does the app contain user-generated content? | **No** — no social feed, comments, or profiles are visible to other users |
| Does the app allow users to interact with strangers? | **No** |
| Does the app share the user's location? | **No** |
| Does the app contain advertising? | **Yes** — banner, interstitial, app open (FREE tier only) |
| Are ads targeted to children? | **No** — `tagForChildDirectedTreatment` is not set; audience is 18+ |
| Does the app contain purchases? | **No** in this build (`SUBSCRIPTIONS_ENABLED = false`) |

**Why 18+ and not "Everyone":** the app is a securities-market simulator. Even though no real
money moves, the subject matter (derivatives, margin, leverage) is financial and the Play
Financial Services policy expects an adult orientation. Declaring 18+ avoids a
"designed for families" review path that would require different ad-SDK configuration.

---

## 2. IARC content rating questionnaire — answers

| Section | Answer | Note |
|---|---|---|
| Violence | None | — |
| Sexuality | None | — |
| Language | None | — |
| Controlled substances | None | — |
| Gambling / simulated gambling | **No** | Paper trading on real exchange instruments is not gambling. There is no wagering, no random payout, and no chance-based outcome — fills use the market price. |
| User interaction / sharing location | None | — |
| Sharing personal information | None | — |
| Digital purchases | None | Billing disabled |
| Ads | **Yes** | Ads are present on the FREE tier |
| Miscellaneous — alarming content | None | — |

**On "simulated gambling":** this is the item most likely to be contested. If a reviewer asks,
the distinction to give is: no stake is wagered, no prize is awarded, virtual balances cannot be
converted to real value, and outcomes are determined by market simulation rather than chance.
That answer is also the reason the app is *not* in the Gambling category.

---

## 3. Financial features declaration (Play "Financial services" policy)

Play asks whether the app provides financial features, and if so which. Answers for this build:

| Declaration | Answer | Reason |
|---|---|---|
| App provides personal loans | **No** | — |
| App is a banking app | **No** | — |
| App facilitates purchase of cryptocurrency | **No** | No crypto instruments offered |
| App provides investment advice / brokerage | **No** | Educational simulator; no execution, no advisory |
| App provides "other financial products or services" | **Yes** | A market-data-driven trading simulator is treated as a financial product by reviewers |

The supporting declarations that must accompany a "Yes" on the last row:

1. **Educational purpose statement** — "This app is a paper-trading simulator for learning. It
   does not execute real trades, hold funds, or provide investment advice."
2. **No real-money flow** — no payment instrument, bank account, UPI ID, or brokerage credential
   is collected anywhere in the app. Verified by the absence of any payment field in
   `packages/mobile/android/app/src/main/assets/www/index.html` and by the `data-safety.md`
   financial-info rows.
3. **In-app disclosure** — present at Profile → *About & Disclaimer* and on the login screen
   ("Practice Mode • Simulated Prices").
4. **Store listing disclosure** — the full description in `listing.md` states educational,
   virtual money, not investment advice, no real trading.
5. **Data source disclosure** — "Prices are simulated/delayed unless you connect your own broker."
   This is accurate for the production default (`MARKET_DATA_PROVIDER=DEMO`,
   `ALLOW_SHARED_LIVE_FEED=false`).

### If you later enable live broker feed

Turning on `ALLOW_SHARED_LIVE_FEED=true` makes the app redistribute a single broker account's data
to all users. Before that release you must:

- Re-check the broker's data-redistribution terms (this is usually prohibited for retail API
  plans), and
- Update the listing to say live data is shown, and
- Re-declare the data-safety form for any new data the broker feed introduces.

Shipping the current build does **not** require any of that, because DEMO is the default.

---

## 4. Ads declaration

| Question | Answer |
|---|---|
| Contains ads | **Yes** |
| Ad formats | Banner (anchored adaptive footer), interstitial, app open |
| Ad network | Google AdMob |
| Ads shown to | FREE tier only; PRO and unresolved-tier users see none |
| Consent | Google UMP; entry point at Profile → *Privacy & Ad Consent Settings* |
| Families policy | Not applicable — audience is 18+ |

Note for the closed test: the `-PtestAds=true` build serves **Google sample ad units**, which
render as test creatives. Sample units must never ship to production; the production-candidate
build (`versionCode 41`) refuses to build if a sample unit leaks in.

---

## 5. Privacy policy URL

`https://sikhotrading.in/privacy`

This URL is already linked from the login screen and the Profile screen, and it must remain
reachable (not a 404) at review time. `https://sikhotrading.in/delete-account` must also resolve
for the account-deletion requirement.

---

## 6. Pre-submission checklist

- [ ] Privacy policy URL returns 200
- [ ] Account deletion URL returns 200
- [ ] Full description contains: educational, virtual money, not investment advice, no real trading
- [ ] "Contains ads" = Yes
- [ ] "In-app purchases" = No
- [ ] Target audience = 18+, not designed for children
- [ ] Data safety form matches `data-safety.md` row for row
- [ ] Financial features: "other" = Yes with the educational statement attached
- [ ] Screenshots include one legible frame with "Practice Mode • Simulated Prices"
- [ ] Closed-test build (`versionCode 40`) uses sample ad units and is **not** promoted to production
