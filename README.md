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

## Pricing

- Base pizza (dough, tomato sauce, mozzarella): **10 lei**
- Each topping adds its own price: pepperoni 5, onions 3, and so on. Prices are editable in **Menu & prices**.
- The server always recalculates prices itself, so a customer can't change them.

## Features

| Who | What |
|---|---|
| Customer (no login) | Topping picker grouped by category, quantity, per-pizza and order notes, cart, live order tracker (received → in the oven → ready → served) |
| Kitchen (admin login) | Live tickets with a sound alert, one-tap Start / Ready / Served, cancel |
| Admin (login) | Today's orders, pizzas, revenue and top toppings; edit base price; add, edit, hide or delete toppings; add or rename tables; printable QR codes; rotate a table's code; change password; IoT device key |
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
