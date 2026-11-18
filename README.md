# Pizzeria IoT — QR table ordering

Customers scan the QR code on their table, build their own pizza, and send the order. It shows up on the kitchen screen right away, and a small IoT device in the kitchen beeps.

```
 Phone (customer)  ──scan QR──▶  /order?table=3&t=…   ──POST order──▶  Node server  ──live (SSE)──▶  Kitchen display
                                       ▲                                   │   ▲
                                       └──── live order status ────────────┘   └── ESP32 buzzer polls /api/device/summary
```

## Run

Requires Node 18 or newer. There are no dependencies to install.

```bash
npm start
```

- Admin: http://localhost:3000/login. The default login is **admin / pizza123**. Change it in **Settings**. You can also set `ADMIN_USER` and `ADMIN_PASSWORD` before the first start.
- Kitchen display: http://localhost:3000/kitchen (admin login required)
- Customer page: open **Admin → Tables & QR** and click **Open**, or scan a QR code with your phone.

Phones must be on the same Wi-Fi as the server. The QR codes use your computer's LAN IP, which the server prints at startup. If it picks the wrong IP, set the address in **Settings → Public address**. If Windows Firewall asks, allow Node on private networks.

## The customer menu

Scanning a table's QR code always opens the menu. It has three tabs:

- **Your choice**: base pizza (dough, tomato sauce, mozzarella) for **10 lei**, plus toppings at their own prices (pepperoni 5, onions 3, and so on).
- **Pizzas**: Patrick's Pizza, Margherita, Diavolo, Quattro Formaggi and more, each in **18" / 22" / 26"**. A pizza's price is its own price plus the size's extra cost.
- **Family deal**: 2 pizzas in 22" plus a third pizza in 18" for free.
- **Beverages**: coffee, cold drinks, lemonades and beers. Matcha can't be ordered: customers who try get a pop-up instead ("We don't serve herbivores"). Any drink can get its own joke pop-up in the admin panel. Drink photos go in `public/img/drinks/` as PNG files.

All prices, sizes, pizzas, and the family deal are editable in **Admin → Menu & prices**. For pizza photos, copy PNG files into `public/img/`, named after the pizza (e.g. `margherita.png`, `patricks-pizza.png`). The full list is in `public/img/README.md`.

The server always recalculates prices itself, so a customer can't change them.

## Features

| Who | What |
|---|---|
| Customer (no login) | Menu with Your choice / Pizzas / Family deal tabs, sizes, notes, cart, live order tracker (received → in the oven → ready → served) |
| Kitchen (admin login) | Live tickets with a sound alert, one-tap Start / Ready / Served, cancel |
| Admin (login) | Today's orders, pizzas, revenue and most popular pizzas; **Reset orders** (deletes all orders, numbering restarts at #1); edit pizzas, sizes, family deal, base price and toppings; add or rename tables; printable QR codes; rotate a table's code; change password; IoT device key |
| IoT device | ESP32 polls `/api/device/summary` with the `X-Device-Key` header. It beeps on each new order, and its LED stays on while orders are waiting |

## Security notes

- Only the admin logs in. Passwords are hashed with scrypt. Sessions use an HttpOnly, SameSite=Strict cookie. After 5 failed logins, that IP is locked out for 15 minutes.
- Every table QR code has a secret token, so nobody can order for a table they aren't sitting at. **New code** invalidates a printed QR.
- Each table can send at most 8 orders per 10 minutes.
- Use HTTPS (a reverse proxy such as Caddy or nginx) if this runs anywhere other than a private restaurant LAN.

## Files

```
server.js                  HTTP server, API, auth, live updates, JSON storage
data/db.json               created on first run (menu, tables, orders, admin)
public/order.html          customer ordering page
public/kitchen.html        kitchen display
public/admin.html          admin panel
public/login.html          staff login
device/kitchen_buzzer.ino  ESP32 kitchen alert (Arduino)
```

To reset everything, stop the server and delete `data/db.json`.
