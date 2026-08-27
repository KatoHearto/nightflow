// Sparse symmetric linear algebra, written out because this program has no
// dependencies.
//
// The hydraulic solver builds one symmetric positive-definite system per
// Newton iteration, and the SPARSITY PATTERN NEVER CHANGES -- it is the
// adjacency of the pipe network, which does not move between iterations. So
// the expensive half (working out where the fill-in goes) is done once, and
// each iteration only refills numbers into a structure that already exists.
// That is the difference between a solver that handles a town and one that
// handles a test case.
//
// The factorisation is the up-looking LDL^T of Davis's LDL package: for each
// row k, walk the elimination tree to find which earlier columns touch it,
// then eliminate against exactly those. It is O(nnz(L)) and it needs no
// searching, which the first draft of this file did in its inner loop.
//
// A dense reference solver and a conjugate-gradient solver live here too, and
// the tests require all three to agree. Three implementations that agree is
// evidence; one implementation is a hope.

/** Symmetric sparsity pattern. Off-diagonal entries only; the diagonal is implied. */
export class SymPattern {
  constructor(n) {
    this.n = n;
    this.edges = new Set();
  }

  /** Record that entry (i, j) may be non-zero. Order does not matter. */
  link(i, j) {
    if (i === j || i < 0 || j < 0) return;
    const [lo, hi] = i < j ? [i, j] : [j, i];
    this.edges.add(lo * this.n + hi);
  }

  /** Neighbour lists of the full symmetric pattern. */
  adjacency() {
    const adj = Array.from({ length: this.n }, () => new Set());
    for (const e of this.edges) {
      const lo = Math.floor(e / this.n);
      const hi = e % this.n;
      adj[lo].add(hi);
      adj[hi].add(lo);
    }
    return adj;
  }

  nnz() {
    return this.edges.size * 2 + this.n;
  }
}

/**
 * Minimum-degree ordering.
 *
 * Eliminating the node with the fewest remaining connections first keeps the
 * fill-in down. Without it, a long main street numbered end to end factorises
 * into a nearly dense triangle. This is the plain quotient-free version:
 * correct, and quadratic in the worst case, which is affordable because pipe
 * networks are sparse and close to planar.
 */
export function minimumDegreeOrder(pattern) {
  const n = pattern.n;
  const adj = pattern.adjacency();
  const gone = new Uint8Array(n);
  const perm = [];

  for (let step = 0; step < n; step += 1) {
    let best = -1;
    let bestDeg = Infinity;
    for (let i = 0; i < n; i += 1) {
      if (gone[i]) continue;
      if (adj[i].size < bestDeg) {
        bestDeg = adj[i].size;
        best = i;
      }
    }
    perm.push(best);
    gone[best] = 1;

    const nbrs = [...adj[best]].filter((k) => !gone[k]);
    for (const k of nbrs) adj[k].delete(best);
    for (let a = 0; a < nbrs.length; a += 1) {
      for (let b = a + 1; b < nbrs.length; b += 1) {
        adj[nbrs[a]].add(nbrs[b]);
        adj[nbrs[b]].add(nbrs[a]);
      }
    }
  }
  return perm;
}

/**
 * Symbolic factorisation.
 *
 * Produces the elimination tree and the column counts of L, in the permuted
 * ordering. Done once per network; the numeric phase reuses it for every
 * Newton iteration of every time step.
 */
export function symbolic(pattern, perm = null) {
  const n = pattern.n;
  const p = perm ?? minimumDegreeOrder(pattern);
  const inv = new Int32Array(n);
  p.forEach((orig, k) => {
    inv[orig] = k;
  });

  // Upper triangle of the permuted matrix, by column: for column k, the rows
  // i < k that are non-zero.
  const upper = Array.from({ length: n }, () => []);
  for (const e of pattern.edges) {
    const a = inv[Math.floor(e / n)];
    const b = inv[e % n];
    const [lo, hi] = a < b ? [a, b] : [b, a];
    upper[hi].push(lo);
  }
  for (const col of upper) col.sort((x, y) => x - y);

  const parent = new Int32Array(n).fill(-1);
  const flag = new Int32Array(n).fill(-1);
  const Lnz = new Int32Array(n);

  for (let k = 0; k < n; k += 1) {
    flag[k] = k;
    for (const i of upper[k]) {
      let cur = i;
      while (flag[cur] !== k) {
        if (parent[cur] === -1) parent[cur] = k;
        Lnz[cur] += 1;
        flag[cur] = k;
        cur = parent[cur];
      }
    }
  }

  const Lp = new Int32Array(n + 1);
  for (let k = 0; k < n; k += 1) Lp[k + 1] = Lp[k] + Lnz[k];

  return { n, perm: p, inv, upper, parent, Lp, fill: Lp[n] };
}

/** Numeric LDL^T factorisation and solve, reusing a symbolic result. */
export class LdlSolver {
  constructor(sym) {
    const { n, Lp } = sym;
    this.sym = sym;
    this.Li = new Int32Array(Lp[n]);
    this.Lx = new Float64Array(Lp[n]);
    this.D = new Float64Array(n);
    this.Y = new Float64Array(n);
    this.patternBuf = new Int32Array(n);
    this.flag = new Int32Array(n);
    this.Lnz = new Int32Array(n);
    this.singularAt = null;
  }

  /**
   * @param {Float64Array} diag diagonal in ORIGINAL numbering
   * @param {Map<number,number>} off off-diagonals keyed lo*n+hi in ORIGINAL numbering
   */
  factor(diag, off) {
    const { n, perm, inv, upper, parent, Lp } = this.sym;
    const { Li, Lx, D, Y, patternBuf, flag, Lnz } = this;
    Y.fill(0);
    flag.fill(-1);
    Lnz.fill(0);
    this.singularAt = null;

    for (let k = 0; k < n; k += 1) {
      let top = n;
      flag[k] = k;
      D[k] = 0;

      // Scatter the permuted column k (upper triangle plus diagonal).
      Y[k] = diag[perm[k]];
      for (const i of upper[k]) {
        const a = perm[i];
        const b = perm[k];
        const key = a < b ? a * n + b : b * n + a;
        Y[i] += off.get(key) ?? 0;

        let cur = i;
        let len = 0;
        while (flag[cur] !== k) {
          patternBuf[len++] = cur;
          flag[cur] = k;
          cur = parent[cur];
        }
        while (len > 0) patternBuf[--top] = patternBuf[--len];
      }

      D[k] = Y[k];
      Y[k] = 0;

      for (; top < n; top += 1) {
        const i = patternBuf[top];
        const yi = Y[i];
        Y[i] = 0;
        const end = Lp[i] + Lnz[i];
        for (let q = Lp[i]; q < end; q += 1) Y[Li[q]] -= Lx[q] * yi;
        const lki = yi / D[i];
        D[k] -= lki * yi;
        Li[end] = k;
        Lx[end] = lki;
        Lnz[i] += 1;
      }

      if (!Number.isFinite(D[k]) || Math.abs(D[k]) < 1e-300) {
        // A zero pivot means a part of the network has no path to any fixed
        // head. Saying which node is more useful than returning numbers.
        this.singularAt = perm[k];
        return false;
      }
    }
    void inv;
    return true;
  }

  /** Solve A x = b, both in ORIGINAL numbering. */
  solve(b) {
    const { n, perm, Lp } = this.sym;
    const { Li, Lx, D, Lnz } = this;
    const y = new Float64Array(n);
    for (let k = 0; k < n; k += 1) y[k] = b[perm[k]];

    for (let k = 0; k < n; k += 1) {
      const end = Lp[k] + Lnz[k];
      for (let q = Lp[k]; q < end; q += 1) y[Li[q]] -= Lx[q] * y[k];
    }
    for (let k = 0; k < n; k += 1) y[k] /= D[k];
    for (let k = n - 1; k >= 0; k -= 1) {
      const end = Lp[k] + Lnz[k];
      for (let q = Lp[k]; q < end; q += 1) y[k] -= Lx[q] * y[Li[q]];
    }

    const x = new Float64Array(n);
    for (let k = 0; k < n; k += 1) x[perm[k]] = y[k];
    return x;
  }
}

/** Dense reference solver. Slow on purpose: it exists to be disagreed with. */
export function denseSolve(diag, off, n, b) {
  const A = Array.from({ length: n }, () => new Float64Array(n));
  for (let i = 0; i < n; i += 1) A[i][i] = diag[i];
  for (const [key, v] of off) {
    const i = Math.floor(key / n);
    const j = key % n;
    A[i][j] = v;
    A[j][i] = v;
  }
  const x = Float64Array.from(b);
  for (let k = 0; k < n; k += 1) {
    let piv = k;
    for (let i = k + 1; i < n; i += 1) if (Math.abs(A[i][k]) > Math.abs(A[piv][k])) piv = i;
    if (Math.abs(A[piv][k]) < 1e-300) return null;
    if (piv !== k) {
      [A[k], A[piv]] = [A[piv], A[k]];
      const t = x[k];
      x[k] = x[piv];
      x[piv] = t;
    }
    for (let i = k + 1; i < n; i += 1) {
      const f = A[i][k] / A[k][k];
      if (f === 0) continue;
      for (let j = k; j < n; j += 1) A[i][j] -= f * A[k][j];
      x[i] -= f * x[k];
    }
  }
  for (let i = n - 1; i >= 0; i -= 1) {
    let s = x[i];
    for (let j = i + 1; j < n; j += 1) s -= A[i][j] * x[j];
    x[i] = s / A[i][i];
  }
  return x;
}

/** Jacobi-preconditioned conjugate gradient. A third opinion. */
export function conjugateGradient(diag, off, n, b, { tol = 1e-13, maxIter = 20000 } = {}) {
  const mul = (v) => {
    const out = new Float64Array(n);
    for (let i = 0; i < n; i += 1) out[i] = diag[i] * v[i];
    for (const [key, val] of off) {
      const i = Math.floor(key / n);
      const j = key % n;
      out[i] += val * v[j];
      out[j] += val * v[i];
    }
    return out;
  };
  const dot = (u, v) => {
    let s = 0;
    for (let i = 0; i < n; i += 1) s += u[i] * v[i];
    return s;
  };
  const norm = (v) => Math.sqrt(dot(v, v));

  const x = new Float64Array(n);
  const r = Float64Array.from(b);
  const z = new Float64Array(n);
  for (let i = 0; i < n; i += 1) z[i] = r[i] / diag[i];
  const p = Float64Array.from(z);
  let rz = dot(r, z);
  const bNorm = norm(b) || 1;

  for (let it = 0; it < maxIter; it += 1) {
    const Ap = mul(p);
    const denom = dot(p, Ap);
    if (Math.abs(denom) < 1e-300) break;
    const alpha = rz / denom;
    for (let i = 0; i < n; i += 1) {
      x[i] += alpha * p[i];
      r[i] -= alpha * Ap[i];
    }
    if (norm(r) / bNorm < tol) return { x, iterations: it + 1, converged: true };
    for (let i = 0; i < n; i += 1) z[i] = r[i] / diag[i];
    const rzNew = dot(r, z);
    const beta = rzNew / rz;
    rz = rzNew;
    for (let i = 0; i < n; i += 1) p[i] = z[i] + beta * p[i];
  }
  return { x, iterations: maxIter, converged: false };
}
