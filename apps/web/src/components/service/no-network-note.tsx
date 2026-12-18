// One line where something needs a network the service does not have
// (services.setNetwork none), with a link to the Advanced tab's Network
// card where it is turned on.

import { cn } from "@seylo/ui/lib/utils";
import { Link } from "@tanstack/react-router";
import { t } from "../../i18n/t";
import type { ServiceDetail } from "./use-service";

export function NoNetworkNote({
  service,
  text,
  className,
}: {
  service: Pick<ServiceDetail, "id" | "projectId">;
  text: string;
  className?: string;
}) {
  return (
    <p data-testid="no-network" className={cn("m-0 text-[12.5px] leading-normal text-muted-foreground", className)}>
      {text}{" "}
      <Link
        to="/p/$projectId/s/$serviceId/advanced"
        params={{ projectId: service.projectId, serviceId: service.id }}
        className="font-medium text-link"
      >
        {t("service.networkSettings")}
      </Link>
    </p>
  );
}
