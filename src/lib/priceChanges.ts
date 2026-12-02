/**
 * Cambios de precio programados: se guardan con fecha y se aplican solos cuando llega
 * (tarea diaria de Vercel y, de respaldo, al abrir la tienda, la caja o el menú).
 */
import { all, get, run, transaction } from "./db";
import { startOfLocalDay } from "./format";

export type PriceChange = {
  id: number;
  product_id: number | null;
  label: string;
  old_price: number | null;
  new_price: number | null;
  new_cost: number | null;
  effective_at: string;
  status: "pendiente" | "aplicado" | "cancelado" | "no_encontrado";
  applied_at: string | null;
  note: string;
  created_at: string;
  force_cost?: number;
  // del producto (solo al listar)
  current_price?: number | null;
  current_cost?: number | null;
};

const LABEL_SQL = "name || CASE WHEN size <> '' THEN ' (' || size || ')' ELSE '' END";

/**
 * Ajuste de precios de diciembre 2026 (propuesta basada en las ventas de noviembre).
 * [producto como aparece en el reporte, precio nuevo en pesos o null = igual, costo a registrar si no tiene]
 */
const DEC_2026: [string, number | null, number | null][] = [
  ["Malteada de Oreo (G 16oz)", 60, null],
  ["Galleta Navideña", 12, null],
  ["Frappé Clásico (G 16oz)", 60, null],
  ["Frappé de sabor (G 16oz)", 65, null],
  ["Malteada Chocolate (G 16oz)", 60, null],
  ["Malteada de Fresa (G 16oz)", 60, null],
  ["Chai (G 16oz)", 60, null],
  ["Chai (M 12oz)", 55, null],
  ["Frappé Oreo (G 16oz)", 90, null],
  ["Frappé tipo Magnum (G 16oz)", 90, null],
  ["Pan Pizza", 45, null],
  ["Browny", 50, null],
  ["Mega Rol", 50, null],
  ["Volován", 22, null],
  ["Galleta Estilo NY Pistache", 60, null],
  ["Galleta Estilo NY M&M's", 60, null],
  ["Galleta Estilo NY Red Velvet", 50, null],
  ["Coca Cola Original (500ml)", 28, null],
  ["Coca Cola Zero (500ml)", 28, null],
  ["Galleta casera", 28, null],
  ["Sándwich de Jamón de Pavo", 45, 26],
  // Combos
  ["Pan Pizza + Tisana", 80, 52],
  ["Pan Pizza + Coca 355ml", 65, 38],
  ["Sándwich + Coca 355ml", 65, 39],
  ["Pan Pizza + Soda Italiana", null, 38],
  ["Mega Rol + 2 cafés 16oz", null, 80],
];

/** Carga una sola vez la lista de diciembre (marca en settings para no repetirla). */
async function seedDecember() {
  const done = await get<{ value: string }>("SELECT value FROM settings WHERE key = 'price_dec2026_v1'");
  if (done) return;
  await transaction(async (q) => {
    const [claimed] = await q<{ key: string }>(
      "INSERT INTO settings (key, value) VALUES ('price_dec2026_v1', '1') ON CONFLICT (key) DO NOTHING RETURNING key",
    );
    if (!claimed) return; // otra instancia ya la cargó
    const when = startOfLocalDay("2026-12-01");
    const now = new Date().toISOString();
    for (const [label, price, cost] of DEC_2026) {
      const matches = await q<{ id: number }>(
        `SELECT id FROM products WHERE lower(trim(${LABEL_SQL})) = lower(trim(?)) ORDER BY active DESC, id`,
        [label],
      );
      const note = "Ajuste de diciembre (ventas de noviembre)";
      if (!matches.length) {
        await q(
          "INSERT INTO price_changes (product_id, label, new_price, new_cost, effective_at, status, note, created_at) VALUES (NULL,?,?,?,?,'no_encontrado',?,?)",
          [label, price == null ? null : price * 100, cost == null ? null : cost * 100, when, note, now],
        );
        continue;
      }
      for (const m of matches)
        await q(
          "INSERT INTO price_changes (product_id, label, new_price, new_cost, effective_at, status, note, created_at) VALUES (?,?,?,?,?,'pendiente',?,?)",
          [m.id, label, price == null ? null : price * 100, cost == null ? null : cost * 100, when, note, now],
        );
    }
  });
}

/** Aplica los cambios cuya fecha ya llegó. Devuelve cuántos aplicó. Seguro de llamar muchas veces. */
export async function applyDuePriceChanges(): Promise<number> {
  try {
    await seedDecember();
    await seedPlanV2();
    await seedPlanV3();
    const nowIso = new Date().toISOString();
    const due = await all<PriceChange>(
      "SELECT * FROM price_changes WHERE status = 'pendiente' AND effective_at <= ? ORDER BY effective_at, id",
      [nowIso],
    );
    let applied = 0;
    for (const c of due) {
      await transaction(async (q) => {
        // Solo una instancia lo aplica aunque corran al mismo tiempo
        const [mine] = await q<{ id: number }>(
          "UPDATE price_changes SET status = 'aplicado', applied_at = ? WHERE id = ? AND status = 'pendiente' RETURNING id",
          [nowIso, c.id],
        );
        if (!mine) return;
        const [p] = await q<{ price: number; cost: number }>("SELECT price, cost FROM products WHERE id = ? FOR UPDATE", [c.product_id]);
        if (!p) {
          await q("UPDATE price_changes SET status = 'no_encontrado' WHERE id = ?", [c.id]);
          return;
        }
        await q("UPDATE price_changes SET old_price = ? WHERE id = ?", [p.price, c.id]);
        if (c.new_price != null) await q("UPDATE products SET price = ? WHERE id = ?", [c.new_price, c.product_id]);
        // El costo solo se llena si el producto no tenía (no pisa un costo real)
        // El costo se reemplaza si viene de la tabla de la dueña (force_cost); si no, solo se llena cuando no tenía
        if (c.new_cost != null && (Number(c.force_cost) === 1 || Number(p.cost) === 0))
          await q("UPDATE products SET cost = ? WHERE id = ?", [c.new_cost, c.product_id]);
        applied++;
      });
    }
    await run("DELETE FROM settings WHERE key = 'price_changes_error'").catch(() => {});
    return applied;
  } catch (e) {
    console.error("precios programados", e);
    const msg = `${new Date().toISOString()} · ${e instanceof Error ? e.message : String(e)}`.slice(0, 500);
    await run(
      "INSERT INTO settings (key, value) VALUES ('price_changes_error', ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
      [msg],
    ).catch(() => {});
    return 0;
  }
}

/** Último error al aplicar cambios de precio (para avisar en Menú), o null. */
export async function priceChangeError(): Promise<string | null> {
  const row = await get<{ value: string }>("SELECT value FROM settings WHERE key = 'price_changes_error'").catch(() => undefined);
  return row?.value ?? null;
}

export async function listPriceChanges(): Promise<PriceChange[]> {
  await seedDecember()
    .then(seedPlanV2)
    .then(seedPlanV3)
    .catch((e) => console.error("precios programados", e));
  return all<PriceChange>(
    `SELECT c.*, p.price AS current_price, p.cost AS current_cost FROM price_changes c
     LEFT JOIN products p ON p.id = c.product_id
     ORDER BY CASE c.status WHEN 'pendiente' THEN 0 WHEN 'no_encontrado' THEN 1 ELSE 2 END, c.effective_at DESC, c.label
     LIMIT 120`,
  );
}

/** Programa (o reemplaza) el precio nuevo de un producto a partir de un día. */
export async function schedulePriceChange(productId: number, newPrice: number, day: string, note = "") {
  const p = await get<{ name: string; size: string }>("SELECT name, size FROM products WHERE id = ?", [productId]);
  if (!p) return;
  await run("UPDATE price_changes SET status = 'cancelado' WHERE product_id = ? AND status = 'pendiente'", [productId]);
  await run(
    "INSERT INTO price_changes (product_id, label, new_price, effective_at, status, note, created_at) VALUES (?,?,?,?,'pendiente',?,?)",
    [productId, p.size ? `${p.name} (${p.size})` : p.name, newPrice, startOfLocalDay(day), note, new Date().toISOString()],
  );
}

export async function cancelPriceChange(id: number) {
  await run("UPDATE price_changes SET status = 'cancelado' WHERE id = ? AND status = 'pendiente'", [id]);
}

// ---------- Estrategia de precios de la dueña (dic 2026 / ene 2027) ----------

/** Compara nombres sin acentos, mayúsculas, signos ni palabras de relleno ("de", "tipo"…). */
function norm(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/brownie/g, "browny")
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter((w) => w && !["de", "del", "tipo", "la", "el", "y"].includes(w))
    .join(" ");
}
const ozOf = (size: string) => size.match(/(\d+)\s*oz/i)?.[1] ?? null;

/**
 * [producto, onzas (null = todos los tamaños), costo, precio diciembre, precio enero] en pesos.
 * Tomado de la tabla "costo / precio / diciembre / enero" que mandó la dueña.
 */
const PLAN_V2: [string, number | null, number | null, number | null, number | null][] = [
  // Bebidas calientes
  ["Espresso", null, 10, 29, 34],
  ["Americano", null, 15, 38, 42],
  ["Capuchino Clásico", 8, 18, 49, 54],
  ["Capuchino Clásico", 12, 22, 54, 59],
  ["Capuchino Clásico", 16, 25, 59, 64],
  ["Capuchino Sabor", 8, 23, 54, 59],
  ["Capuchino Sabor", 12, 26, 59, 64],
  ["Capuchino Sabor", 16, 27, 64, 69],
  ["Latte Clásico", 8, 19, 49, 54],
  ["Latte Clásico", 12, 22, 54, 59],
  ["Latte Clásico", 16, 25, 59, 64],
  ["Latte Sabor", 8, 21, 54, 59],
  ["Latte Sabor", 12, 24, 59, 64],
  ["Latte Sabor", 16, 28, 64, 69],
  ["Capuchino Moka", 8, 21, 54, 59],
  ["Capuchino Moka", 12, 26, 59, 64],
  ["Capuchino Moka", 16, 30, 64, 69],
  // Calientes sin café
  ["Chocolate", 8, 13, 44, 49],
  ["Chocolate", 12, 18, 49, 54],
  ["Chocolate", 16, 22, 54, 59],
  ["Chai", 8, 19, 54, 59],
  ["Chai", 12, 26, 59, 64],
  ["Chai", 16, 34, 64, 69],
  ["Tisana", 12, 21, 49, 54],
  ["Tisana", 16, 27, 59, 64],
  // Bebidas frías
  ["Iced Capuchino Clásico", 16, 23, 59, 64],
  ["Iced Capuchino Sabor", 16, 29, 64, 69],
  ["Iced Latte Clásico", 16, 22, 59, 64],
  ["Iced Latte Sabor", 16, 24, 64, 69],
  ["Frappé Clásico", 16, 31, 64, 69],
  ["Frappé Sabor", 16, 37, 69, 74],
  ["Tisana Frutal", 16, 28, 59, 64],
  ["Soda Italiana", 16, 13, 64, 69],
  // Frappés especiales
  ["Frappé Gansito", null, 52, 89, 95],
  ["Frappé Tipo Magnum", null, 52, 89, 95],
  ["Frappé Mordisco", null, 52, 89, 95],
  ["Frappé Pingüino", null, 52, 89, 95],
  ["Frappé Oreo", null, 52, 89, 95],
  // Malteadas
  ["Malteada Oreo", null, 22, 64, 69],
  ["Malteada Fresa", null, 22, 64, 69],
  ["Malteada Chocolate", null, 22, 64, 69],
  ["Malteada Vainilla", null, 22, 64, 69],
  // Snacks
  ["Baguette Pechuga de Pollo", null, 62, 89, 95],
  ["Baguette Jamón de Pavo", null, 48, 68, 75],
  ["Sándwich Pechuga de Pollo", null, 36, 74, 85],
  ["Sándwich Jamón de Pavo", null, 27, 42, 54],
  ["Pan Pizza", null, 25, 42, 45],
  // Snacks especiales
  ["Boneless", null, 57, 119, 125],
  ["Palomitas de pollo", null, 38, 109, 115],
  // Postres
  ["Rol individual", null, 20, 39, 44],
  ["Mega Rol", null, 28, 54, 59],
  ["Volován", null, 13, 21, 25],
  ["Galleta Estilo NY Red Velvet", null, 37, 49, 54],
  ["Galleta Estilo NY Chispas de Chocolate", null, 37, 55, 59],
  ["Galleta Estilo NY Pistache", null, 47, 59, 65],
  ["Galleta Estilo NY M&M's", null, 47, 59, 65],
  ["Galleta bolillito", null, 1.24, 8, 8],
  ["Galleta Avena Grande", null, 2.6, 10, 10],
  ["Galleta Avena", null, 3, 7, 7],
  ["Galleta Casera", null, 20, 27, 30],
  ["Galleta Navideña", null, 7, 12, 12],
  ["Barra Power Max", null, 19, 32, 32],
  ["Barra Brownie", null, 8, 19, 19],
  ["Barra Brownie zero", null, 8, 19, 19],
  ["Brownie", null, 30, 49, 55],
  ["Affogato", null, null, 49, 59],
  // Combos
  ["Pan pizza + Coca 355ml", null, 48, 69, 74],
  ["Pan pizza + Tisana", null, 58, 79, 85],
  ["Pan pizza + Soda Italiana", null, 43, 89, 95],
  ["Sándwich + Coca 355ml", null, 50, 69, 75],
  ["Sándwich + Tisana", null, 60, 79, 86],
  ["Sándwich + Soda Italiana", null, 45, 89, 94],
  ["Rol Individual + Café 16oz", null, 49, 89, 94],
  ["Mega Rol + 2 cafés 16oz", null, 86, 155, 159],
  // Refrescos ("Coca cola" en la tabla)
  ["Coca Cola Original", null, 18, 29, 34],
  ["Coca Cola Zero", null, null, 29, 34],
];

/**
 * Carga una sola vez un plan de la dueña (marca en settings): precios de diciembre ya y,
 * si trae, los de enero el 1/1/2027. Cancela todo lo pendiente anterior (lo sustituye).
 */
async function seedOwnerPlan(marker: string, plan: typeof PLAN_V2, note: string) {
  const done = await get<{ value: string }>("SELECT value FROM settings WHERE key = ?", [marker]);
  if (done) return;
  await transaction(async (q) => {
    const [claimed] = await q<{ key: string }>(
      "INSERT INTO settings (key, value) VALUES (?, '1') ON CONFLICT (key) DO NOTHING RETURNING key",
      [marker],
    );
    if (!claimed) return;
    await q("UPDATE price_changes SET status = 'cancelado' WHERE status IN ('pendiente', 'no_encontrado')");
    const products = await q<{ id: number; name: string; size: string; active: number }>("SELECT id, name, size, active FROM products");
    const nowIso = new Date(Date.now() - 1000).toISOString();
    const january = startOfLocalDay("2027-01-01");
    const cents = (v: number | null) => (v == null ? null : Math.round(v * 100));
    for (const [name, oz, cost, dec, jan] of plan) {
      const key = norm(name);
      const matches = products.filter((p) => norm(p.name) === key && (oz == null || ozOf(p.size) === String(oz)));
      const label = oz ? `${name} ${oz}oz` : name;
      if (!matches.length) {
        await q(
          "INSERT INTO price_changes (product_id, label, new_price, new_cost, force_cost, effective_at, status, note, created_at) VALUES (NULL,?,?,?,1,?,'no_encontrado',?,?)",
          [label, cents(dec), cents(cost), nowIso, note, nowIso],
        );
        continue;
      }
      for (const p of matches) {
        const pLabel = p.size ? `${p.name} (${p.size})` : p.name;
        await q(
          "INSERT INTO price_changes (product_id, label, new_price, new_cost, force_cost, effective_at, status, note, created_at) VALUES (?,?,?,?,1,?,'pendiente',?,?)",
          [p.id, pLabel, cents(dec), cents(cost), nowIso, note, nowIso],
        );
        if (jan != null && jan !== dec)
          await q(
            "INSERT INTO price_changes (product_id, label, new_price, effective_at, status, note, created_at) VALUES (?,?,?,?,'pendiente',?,?)",
            [p.id, pLabel, cents(jan), january, note.replace("dic 2026", "ene 2027"), nowIso],
          );
      }
    }
  });
}

/** Primera tabla de la dueña (dic + ene). Ya sustituida por la v3. */
const seedPlanV2 = () => seedOwnerPlan("price_plan_v2", PLAN_V2, "Estrategia dic 2026 (tabla de la dueña)");

/** Segunda tabla de la dueña (1/12/2026): solo diciembre, precios más suaves; cancela lo de enero. */
const seedPlanV3 = () => seedOwnerPlan("price_plan_v3", PLAN_V3, "Precios dic 2026 v2 (tabla de la dueña)");

/** [producto, onzas (null = todos), costo, precio diciembre, enero (null = sin cambio)] en pesos. */
const PLAN_V3: typeof PLAN_V2 = [
  ["Espresso", null, 10, 29, null],
  ["Americano", null, 15, 38, null],
  ["Capuchino Clásico", 8, 18, 45, null],
  ["Capuchino Clásico", 12, 22, 49, null],
  ["Capuchino Clásico", 16, 25, 55, null],
  ["Capuchino Sabor", 8, 23, 49, null],
  ["Capuchino Sabor", 12, 26, 55, null],
  ["Capuchino Sabor", 16, 27, 59, null],
  ["Latte Clásico", 8, 19, 45, null],
  ["Latte Clásico", 12, 22, 49, null],
  ["Latte Clásico", 16, 25, 55, null],
  ["Latte Sabor", 8, 21, 49, null],
  ["Latte Sabor", 12, 24, 55, null],
  ["Latte Sabor", 16, 28, 59, null],
  ["Capuchino Moka", 8, 21, 49, null],
  ["Capuchino Moka", 12, 26, 54, null],
  ["Capuchino Moka", 16, 30, 59, null],
  ["Chocolate", 8, 13, 40, null],
  ["Chocolate", 12, 18, 45, null],
  ["Chocolate", 16, 22, 49, null],
  ["Chai", 8, 19, 49, null],
  ["Chai", 12, 26, 55, null],
  ["Chai", 16, 34, 59, null],
  ["Tisana", 12, 21, 50, null],
  ["Tisana", 16, 27, 59, null],
  ["Iced Capuchino Clásico", 16, 23, 59, null],
  ["Iced Capuchino Sabor", 16, 29, 64, null],
  ["Iced Latte Clásico", 16, 22, 55, null],
  ["Iced Latte Sabor", 16, 24, 59, null],
  ["Frappé Clásico", 16, 31, 59, null],
  ["Frappé Sabor", 16, 37, 65, null],
  ["Tisana Frutal", 16, 28, 55, null],
  ["Soda Italiana", 16, 13, 59, null],
  ["Frappé Gansito", null, 52, 89, null],
  ["Frappé Tipo Magnum", null, 52, 89, null],
  ["Frappé Mordisco", null, 52, 89, null],
  ["Frappé Pingüino", null, 52, 89, null],
  ["Frappé Oreo", null, 52, 89, null],
  ["Malteada Oreo", null, 22, 59, null],
  ["Malteada Fresa", null, 22, 59, null],
  ["Malteada Chocolate", null, 22, 59, null],
  ["Malteada Vainilla", null, 22, 59, null],
  ["Baguette Pechuga de Pollo", null, 62, 89, null],
  ["Baguette Jamón de Pavo", null, 48, 69, null],
  ["Sándwich Pechuga de Pollo", null, 36, 74, null],
  ["Sándwich Jamón de Pavo", null, 27, 45, null],
  ["Pan Pizza", null, 25, 42, null],
  ["Boneless", null, 57, 119, null],
  ["Palomitas de pollo", null, 38, 109, null],
  ["Rol individual", null, 20, 35, null],
  ["Mega Rol", null, 28, 54, null],
  ["Volován", null, 13, 21, null],
  ["Galleta Estilo NY Red Velvet", null, 37, 49, null],
  ["Galleta Estilo NY Chispas de Chocolate", null, 37, 55, null],
  ["Galleta Estilo NY Pistache", null, 47, 59, null],
  ["Galleta Estilo NY M&M's", null, 47, 59, null],
  ["Galleta bolillito", null, 1.24, 8, null],
  ["Galleta Avena Grande", null, 2.6, 10, null],
  ["Galleta Avena", null, 3, 7, null],
  ["Galleta Casera", null, 20, 27, null],
  ["Galleta Navideña", null, 7, 12, null],
  ["Barra Power Max", null, 19, 32, null],
  ["Barra Brownie", null, 8, 19, null],
  ["Barra Brownie zero", null, 8, 19, null],
  ["Brownie", null, 30, 49, null],
  ["Affogato", null, null, 49, null],
  ["Pan pizza + Coca 355ml", null, 48, 69, null],
  ["Pan pizza + Tisana", null, 58, 79, null],
  ["Pan pizza + Soda Italiana", null, 43, 89, null],
  ["Sándwich + Coca 355ml", null, 50, 65, null],
  ["Sándwich + Tisana", null, 60, 79, null],
  ["Sándwich + Soda Italiana", null, 45, 89, null],
  ["Rol Individual + Café 16oz", null, 49, 85, null],
  ["Mega Rol + 2 cafés 16oz", null, 86, 148, null],
  ["Coca Cola Original", null, 18, 29, null],
  ["Coca Cola Zero", null, null, 29, null],
];
