// A service without a network (services.setNetwork none): the Domains tab
// and the overview's Domains panel do not offer what the panel refuses
// (noNetwork), and say why with a link to the Network card.

import { expect, test } from "bun:test";
import { domains } from "@seylo/ops";
import type { ReactNode } from "react";
import { t } from "../../../i18n/t";
import { type Answer, renderStatic } from "../../../test/render";
import { DomainsPanel } from "../overview/overview-page";
import type { ServiceDetail } from "../use-service";
import { DomainsPage } from "./domains-page";

const service = (over: Partial<ServiceDetail> = {}) =>
  ({
    id: "svcworker0000001",
    projectId: "projacmeshop0001",
    name: "worker",
    kind: "app",
    parentId: null,
    ports: [],
    network: "project",
    countryHeader: false,
    ...over,
  }) as unknown as ServiceDetail;

const answers: Answer[] = [[domains.list, { serviceId: "svcworker0000001" }, { domains: [], autoDomainSuggestion: "worker.de1.acme.dev" }]];
const render = (screen: () => ReactNode) => renderStatic(screen, answers).then((html) => html.replace(/&#x27;/g, "'"));
const addDisabled = new RegExp(`<button[^>]*disabled=""[^>]*title="${t("serviceDomains.noNetwork.add")}"`);

test("without a network the Domains tab offers no domain, no automatic one, no timed expose or tunnel, and says why", async () => {
  const out = await render(() => <DomainsPage service={service({ network: "none" })} />);
  expect(out).toContain(t("serviceDomains.noNetwork.domains"));
  expect(out).toContain(t("serviceDomains.noNetwork.dev"));
  expect(out).toContain(`href="/p/projacmeshop0001/s/svcworker0000001/advanced"`);
  expect(out).toContain(t("service.networkSettings"));
  expect(out).toMatch(addDisabled);
  // The automatic domain is not suggested, and the empty list does not invite one.
  expect(out).not.toContain("worker.de1.acme.dev");
  expect(out).not.toContain(t("serviceDomains.emptyHint"));
});

test("with the project network nothing changes", async () => {
  const out = await render(() => <DomainsPage service={service()} />);
  expect(out).not.toContain('data-testid="no-network"');
  expect(out).toContain("worker.de1.acme.dev");
  expect(out).not.toMatch(addDisabled);
});

test("the overview's Domains panel keeps its + off without a network", async () => {
  expect(await render(() => <DomainsPanel service={service({ network: "none" })} />)).toMatch(
    new RegExp(`<button[^>]*disabled=""[^>]*title="${t("serviceDomains.noNetwork.add")}"`),
  );
  expect(await render(() => <DomainsPanel service={service()} />)).not.toContain("disabled=");
});
