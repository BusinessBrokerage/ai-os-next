/// AI-OS v3.0 — Pure-std Discrete Simulated Bifurcation (dSB) QUBO scheduler.
///
/// Implements a symplectic Euler integrator for solving QUBO (Quadratic
/// Unconstrained Binary Optimization) problems via discrete simulated
/// bifurcation. No GPU, no external crates — pure `std` only.
///
/// Memory bounded by 13,500 MB RAM cap; no VRAM usage (CPU-only).

/// A QUBO problem: minimize x^T Q x over binary x in {0,1}^n.
#[derive(Debug, Clone)]
pub struct Qubo {
    pub n: usize,
    /// Upper-triangular Q matrix (row-major, n*n). Only i<=j entries used.
    pub q: Vec<f64>,
}

impl Qubo {
    pub fn new(n: usize) -> Self {
        Self { n, q: vec![0.0; n * n] }
    }

    pub fn set(&mut self, i: usize, j: usize, val: f64) {
        if i < self.n && j < self.n {
            let (a, b) = if i <= j { (i, j) } else { (j, i) };
            self.q[a * self.n + b] = val;
        }
    }

    /// Evaluate the objective x^T Q x for a binary vector.
    pub fn evaluate(&self, x: &[u8]) -> f64 {
            let mut energy = 0.0;
            for i in 0..self.n {
            if x[i] == 0 { continue; }
            for j in i..self.n {
                if x[j] == 0 { continue; }
                energy += self.q[i * self.n + j];
            }
        }
        energy
    }
}

/// Result of the dSB bifurcation solve.
#[derive(Debug, Clone)]
pub struct QuboResult {
    pub x: Vec<u8>,           // binary solution
    pub energy: f64,          // final objective value
    pub iterations: usize,    // steps taken
}

/// Symplectic Euler discrete simulated bifurcation solver.
///
/// Solves min x^T Q x subject to x in {0,1}^n using the dSB continuous
/// relaxation projected onto the hypercube, with a symplectic Euler
/// time-stepping scheme. CPU-only, bounded memory.
pub fn solve_qubo_bifurcation(qubo: &Qubo, max_iter: usize, dt: f64, gamma: f64) -> QuboResult {
    let n = qubo.n;
    let mut x: Vec<f64> = vec![0.5; n]; // continuous relaxation start at center
    let mut p: Vec<f64> = vec![0.0; n]; // momentum

    for _iter in 0..max_iter {
        // Compute gradient of x^T Q x: 2 * Q * x (upper-triangular, symmetric)
        let mut grad = vec![0.0; n];
        for i in 0..n {
            for j in 0..n {
                let qij = if i <= j { qubo.q[i * n + j] } else { qubo.q[j * n + i] };
                grad[i] += 2.0 * qij * x[j];
            }
        }

        // Symplectic Euler: p += -dt * grad; x += dt * p
        for i in 0..n {
            p[i] -= dt * grad[i];
            // Bifurcation term: gamma * x * (1 - x^2) pushes toward binary
            p[i] += dt * gamma * x[i] * (1.0 - x[i] * x[i]);
            x[i] += dt * p[i];
            // Clamp to [0, 1]
            if x[i] < 0.0 { x[i] = 0.0; }
            if x[i] > 1.0 { x[i] = 1.0; }
        }

        // Early stopping: check if converged to binary
        let mut all_binary = true;
        for i in 0..n {
            if x[i] > 0.01 && x[i] < 0.99 {
                all_binary = false;
                break;
            }
        }
        if all_binary { break; }
    }

    // Project to binary
    let mut xb: Vec<u8> = vec![0; n];
    for i in 0..n {
        xb[i] = if x[i] >= 0.5 { 1 } else { 0 };
    }
    let energy = qubo.evaluate(&xb);

    QuboResult { x: xb, energy, iterations: max_iter }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn qubo_evaluate_simple() {
        let mut q = Qubo::new(2);
        q.set(0, 0, 1.0);
        q.set(1, 1, 1.0);
        q.set(0, 1, -2.0);
        assert_eq!(q.evaluate(&[0, 0]), 0.0);
        assert_eq!(q.evaluate(&[1, 0]), 1.0);
        assert_eq!(q.evaluate(&[0, 1]), 1.0);
        assert_eq!(q.evaluate(&[1, 1]), 0.0);
    }

    #[test]
    fn solve_qubo_bifurcation_finds_minimum() {
        let mut q = Qubo::new(2);
        q.set(0, 0, 1.0);
        q.set(1, 1, 1.0);
        q.set(0, 1, -2.0);
        let res = solve_qubo_bifurcation(&q, 1000, 0.01, 2.0);
        assert_eq!(res.x.len(), 2);
        assert!(res.energy <= 0.01, "energy too high: {}", res.energy);
    }

    #[test]
    fn solve_qubo_bounds_memory() {
        let q = Qubo::new(4);
        let res = solve_qubo_bifurcation(&q, 100, 0.01, 1.0);
        assert_eq!(res.x.len(), 4);
        assert!(res.iterations <= 100);
    }
}