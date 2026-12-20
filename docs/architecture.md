# ClairOS Architecture

> A unified family operations platform for managing the interlinked complexities of domestic life.

## Overview

ClairOS is a "Family Operating System" designed to help households manage shopping lists, recipes, meal planning, chores, schedules, and reminders in a cohesive, interconnected way.

> [!TIP]
> For a user-facing description of features, see [Product Features](./product-features.md).

### Design Philosophy

1. **Everything is Connected**: Real-life domestic tasks don't exist in isolation. A recipe needs ingredients (shopping), gets cooked on a specific day (calendar), might require prep work (tasks), and could involve multiple family members. Our data model and UI reflect these natural relationships.

2. **Reduce Cognitive Load**: Instead of juggling multiple apps, families have one place to manage everything. Cross-linking means you don't have to remember or manually coordinate—the system does it for you.

3. **Warm & Welcoming**: The interface uses a warm color palette and soft design language. It should feel like a comfortable kitchen table, not a corporate productivity tool.

4. **Family-First**: Designed for households of all types—traditional families, roommates, couples, or individuals managing complex lives.

## Technical Stack

| Layer | Technology | Purpose |
|-------|------------|---------|
| **Runtime** | Cloudflare Workers | Serverless edge runtime |
| **Frontend** | Vite + React 19 | Fast dev experience, modern React features |
| **UI Components** | Shadcn UI (via base-ui) | Accessible, customizable components |
| **Styling** | Tailwind CSS 4 | Utility-first styling with design tokens |
| **Routing** | React Router 7 | Client-side navigation |
| **State/Fetching** | TanStack Query | Server state management with caching |
| **Backend** | Hono | Lightweight, fast HTTP framework |
| **Database** | Cloudflare D1 (SQLite) | Relational data storage |
| **ORM** | Drizzle | Type-safe database access |
| **File storage** | Cloudflare R2 | Recipe images |
| **Auth** | BetterAuth | Sessions, passwords, Google OAuth |
| **Authorisation** | App-level policy | Family roles in `family_members` (`api/src/auth/policy.ts`) |
| **Validation** | Zod | Runtime type validation for API |
| **Deployment** | `wrangler deploy` | One Worker serves the API and the SPA |

## Project Structure

```
clair-os/
├── package.json              # pnpm workspace root
├── wrangler.jsonc            # Worker config: D1/R2 bindings, static assets
├── packages/
│   └── shared/               # Shared types & utilities
├── api/                      # Hono backend, deployed as the Worker
│   └── src/
│       ├── db/               # Drizzle schema & D1 migrations
│       ├── routes/           # API endpoints
│       ├── auth/             # Session middleware + authorisation policy
│       └── lib/              # R2 storage helpers
├── app/                      # Vite + React frontend (built to app/dist)
│   └── src/
│       ├── routes/           # Page components
│       ├── components/       # UI components
│       └── lib/              # Utilities & API client
├── scripts/
│   └── pg-to-d1/             # One-time Postgres → D1 data migration
└── docs/                     # Documentation
```

## Core Modules

### 1. Recipes
Store family recipes with ingredients, instructions, prep/cook times, and tags. Each recipe can be linked to meals and automatically populate shopping lists.

### 2. Shopping Lists
Dynamic lists that can be created manually or generated from recipes. Items track their source (which recipe needs them) and can be checked off during shopping.

### 3. Meal Planning
Schedule meals on a calendar. Can link to recipes, auto-generate shopping lists for the week, and create preparation reminders.

### 4. Tasks & Chores
Assignable tasks with optional recurrence (daily, weekly, monthly). Great for household chores that rotate among family members.

### 5. Calendar
Unified view of all scheduled items—meals, appointments, task due dates, and custom events. Each family member can have a designated color.

### 6. Reminders
Time-based or contextual reminders that can be attached to tasks, events, or standalone.

## Entity Relationships

The power of ClairOS comes from how entities link together:

```
Recipe ──creates──▶ Shopping List Items
   │
   └──scheduled as──▶ Meal ──appears on──▶ Calendar Event
                        │
                        └──generates──▶ Task (prep work, cleanup)
```

### Link Types

| Relationship | Example |
|-------------|---------|
| **Recipe → Shopping** | "Add ingredients to list" |
| **Recipe → Meal** | "Schedule this for Tuesday" |
| **Meal → Calendar** | Appears as dinner event |
| **Task → Member** | "Assigned to Alex" |
| **Task → Calendar** | Due date shows on calendar |
| **Reminder → Task** | "Don't forget to defrost chicken" |

## PWA Capabilities

ClairOS is a Progressive Web App, providing:

- **Installable**: Add to home screen on any device
- **Offline Support**: Basic functionality without internet
- **Push Notifications**: Reminders and updates (when configured)
- **Responsive**: Works on phones, tablets, and desktops

## Deployment

Deployed to Cloudflare as a single Worker that serves both the API and the built
SPA from one origin:

```bash
pnpm deploy
```

See [Deployment](./deployment.md) for first-time setup, and
[Migrating to Cloudflare](./migration-to-cloudflare.md) for the one-time move off
the old Postgres/Docker stack.

## Future Considerations

- [ ] Real-time sync via WebSockets
- [ ] AI-powered meal suggestions based on history
- [ ] Barcode scanning for pantry management
- [ ] Integration with grocery delivery APIs
- [ ] Import recipes from URLs
- [ ] Mobile apps (React Native or native)
