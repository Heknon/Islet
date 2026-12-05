import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterAll, describe, expect, it } from "bun:test";

/**
 * The deploy/terraform/islet module: `terraform validate`, `terraform plan` against a real cluster, and with an image
 * the cluster has, `terraform apply` and `terraform destroy`. Opt-in, since `terraform init` downloads the helm and
 * kubernetes providers:
 *   ISLET_TERRAFORM=/path/to/terraform ISLET_K8S_E2E_KUBECONFIG=/etc/rancher/k3s/k3s.yaml \
 *   ISLET_TF_E2E_IMAGE=ghcr.io/heknon/islet:0.1.0 bun test deploy/terraform/islet
 * TF_PLUGIN_CACHE_DIR is honoured.
 */

const TERRAFORM = process.env.ISLET_TERRAFORM;
const KUBECONFIG = process.env.ISLET_K8S_E2E_KUBECONFIG;
const MODULE = import.meta.dir;
const CHART = resolve(MODULE, "../../helm/islet");
const IMAGE = process.env.ISLET_TF_E2E_IMAGE;
const run = TERRAFORM && existsSync(TERRAFORM) ? describe : describe.skip;

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function root(inputs: string, options: { source?: string; chart?: boolean; namespace?: string } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "islet-tf-"));
  dirs.push(dir);
  writeFileSync(
    join(dir, "main.tf"),
    `provider "kubernetes" {
  config_path = ${JSON.stringify(KUBECONFIG ?? "/dev/null")}
}
provider "helm" {
  kubernetes {
    config_path = ${JSON.stringify(KUBECONFIG ?? "/dev/null")}
  }
}
module "islet" {
  source      = ${JSON.stringify(options.source ?? MODULE)}
${options.chart === false ? "" : `  chart       = ${JSON.stringify(CHART)}\n`}  namespace   = "${options.namespace ?? `islet-tf-plan-${process.pid}`}"
  public_url  = "https://islet.example.com"
  gateway_url = "wss://gw.example.com"
  auth_providers = [{ kind = "password" }]
${inputs}
}
`,
  );
  return dir;
}

const tf = (dir: string, ...args: string[]) => spawnSync(TERRAFORM!, [`-chdir=${dir}`, ...args, "-no-color", ...(args[0] === "validate" ? [] : ["-input=false"])], { encoding: "utf8", env: { ...process.env, KUBECONFIG } });

run("the islet Terraform module", () => {
  it("validates", () => {
    const dir = root(`  database_url = "postgres://islet:pw@db:5432/islet"`);
    const init = tf(dir, "init", "-backend=false");
    expect(init.stderr).toBe("");
    const validate = tf(dir, "validate");
    expect(validate.stdout).toContain("The configuration is valid");
  }, 300_000);

  (KUBECONFIG ? it : it.skip)(
    "plans the release and its Secrets against the cluster",
    () => {
      const dir = root(`  database_url   = "postgres://islet:pw@db:5432/islet"
  encryption_key = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE="
  gateway_secret = "0123456789abcdef0123456789abcdef"`);
      expect(tf(dir, "init").status).toBe(0);
      const plan = tf(dir, "plan");
      expect(plan.stderr).toBe("");
      expect(plan.stdout).toContain("Plan: 4 to add, 0 to change, 0 to destroy.");
      expect(plan.stdout).toContain('module.islet.helm_release.islet will be created');
      // Secret values stay out of the plan output.
      expect(plan.stdout).not.toContain("0123456789abcdef0123456789abcdef");
      expect(plan.stdout).not.toContain("islet:pw@");

      // An existing keys Secret and database Secret: the module creates neither.
      const existing = root(`  keys_secret     = "islet-keys"
  database_secret = "islet-db"`);
      expect(tf(existing, "init").status).toBe(0);
      expect(tf(existing, "plan").stdout).toContain("Plan: 2 to add, 0 to change, 0 to destroy.");

      // Two database sources at once are refused before anything is planned.
      const both = root(`  database_url     = "postgres://islet:pw@db:5432/islet"
  bundled_postgres = true
  keys_secret      = "islet-keys"`);
      expect(tf(both, "init").status).toBe(0);
      expect(tf(both, "plan").stderr).toContain("exactly one of database_url");
    },
    600_000,
  );

  (KUBECONFIG && IMAGE ? it : it.skip)(
    "applies and destroys from a fresh copy, with the chart found next to the module and its dependency built",
    () => {
      // A copy as a checkout has it: no charts/*.tgz, and the root module in a directory of its own.
      const copy = mkdtempSync(join(tmpdir(), "islet-tf-copy-"));
      dirs.push(copy);
      const skip = (path: string) => !path.endsWith(".tgz") && !path.endsWith(".test.ts") && !path.includes(".terraform");
      cpSync(MODULE, join(copy, "deploy/terraform/islet"), { recursive: true, filter: skip });
      for (const chart of ["islet", "islet-kubernetes"]) cpSync(resolve(MODULE, "../../helm", chart), join(copy, "deploy/helm", chart), { recursive: true, filter: skip });
      const ns = `islet-tf-${process.pid}`;
      const [repository, tag] = IMAGE!.split(/:(?=[^:/]+$)/);
      const dir = root(
        `  release_name        = "islet-tf"
  replicas            = 1
  bundled_postgres    = true
  bundled_minio       = true
  kubernetes_provider = true
  postgres_password   = "0123456789abcdef0123"
  minio_root_password = "fedcba98765432100123"
  encryption_key      = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE="
  gateway_secret      = "0123456789abcdef0123456789abcdef"
  image_repository    = ${JSON.stringify(repository)}
  image_tag           = ${JSON.stringify(tag)}
  timeout             = 600
  values              = [yamlencode({ image = { pullPolicy = "IfNotPresent" }, podDisruptionBudget = { enabled = false }, postgres = { bundled = { storage = "1Gi" } }, minio = { bundled = { storage = "1Gi" } } })]`,
        { source: "", chart: false, namespace: ns },
      );
      // A relative source, as the docs give it: Terraform uses that directory in place (an absolute one it copies
      // alone into .terraform/modules, without the chart beside it).
      const main = join(dir, "main.tf");
      writeFileSync(main, readFileSync(main, "utf8").replace('source      = ""', `source      = ${JSON.stringify(relative(dir, join(copy, "deploy/terraform/islet")))}`));
      const kubectl = (...args: string[]) => spawnSync("kubectl", args, { encoding: "utf8", env: { ...process.env, KUBECONFIG } });
      try {
        expect(tf(dir, "init").status).toBe(0);
        const apply = tf(dir, "apply", "-auto-approve");
        expect(apply.stderr).toBe("");
        expect(apply.stdout).toContain("Apply complete!");
        // wait = true: the release's pods are ready. The environments' namespace exists, as the chart's default says.
        expect(kubectl("-n", ns, "get", "deploy", "islet-tf", "-o", "jsonpath={.status.readyReplicas}").stdout).toBe("1");
        expect(kubectl("get", "namespace", "islet-tf-environments", "-o", "name").stdout.trim()).toBe("namespace/islet-tf-environments");
        expect(kubectl("-n", ns, "get", "statefulset", "islet-tf-minio", "-o", "jsonpath={.status.readyReplicas}").stdout).toBe("1");
        const destroy = tf(dir, "destroy", "-auto-approve");
        expect(destroy.stderr).toBe("");
        expect(destroy.stdout).toContain("Destroy complete!");
        for (let i = 0; i < 120 && kubectl("get", "namespace", ns, "islet-tf-environments", "-o", "name").stdout.trim(); i++) Bun.sleepSync(1000);
        expect(kubectl("get", "namespace", ns, "islet-tf-environments", "-o", "name").stdout.trim()).toBe("");
      } finally {
        tf(dir, "destroy", "-auto-approve");
        kubectl("delete", "namespace", ns, "islet-tf-environments", "--ignore-not-found", "--wait=false");
      }
    },
    1_200_000,
  );
});
