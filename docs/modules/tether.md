# Tether — admin accounts and community managers

The full Tether context (devices, policy, Android app) lives in the `/tether` skill. This file covers only the admin accounts.

## Model

- `TetherAdmin` (`server/models/TetherAdmin.js`): `name`, `email` (unique), `passwordHash`, `role` (`admin` | `superadmin`), `active`, `tokenVersion`.
- Each `Community` (`server/models/Community.js`) has exactly one manager in `adminId`. An `admin` sees only communities whose `adminId` is its own; a `superadmin` sees all of them.

## Rules (`server/routes/tetherRoutes.js`)

- **Create** (`POST /admin/members/invite`): the community is optional. If one is chosen, it moves to the new admin (it replaces the previous manager). If the community assignment fails, the new account is deleted again so no half-created account is left behind.
- **Assign** (`PUT /admin/communities/:id/manager`): only to an active admin. Devices, community code and policy are not touched.
- **Delete** (`DELETE /admin/members/:id`): a real delete, not a deactivation.
  - Refused (409) while the admin manages an active community, and the response lists those communities. Move them to another admin first.
  - Refused (400) for the account you are signed in with. Another superadmin can be deleted.
  - Deleted communities that pointed at it are moved to the superadmin doing the delete, so no reference is left dangling.
  - The email becomes free again. `requireTetherAuth` reads the admin from the DB on every request, so its tokens stop working at once.
- Old admins with `active: false` (from the time when "delete" only deactivated) are still listed with the "הגישה בוטלה" badge, and can now be deleted for real.

## Screen (`client/src/pages/tether/AdminsTab.jsx`)

- After every change it reloads both lists from the server, so ownership shown on screen cannot drift.
- A community with no active manager (missing or deactivated owner) shows a warning, and its manager list holds active admins only.
- Each admin card shows the communities it manages. The delete button is greyed out while it has any.
