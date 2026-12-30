import { ComputerTerminal01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Badge } from "@/components/ui/badge";

export function RexBadge() {
  return (
    <Badge variant="outline" className="gap-1.5 border-primary/25 bg-primary/10 text-violet-300">
      <HugeiconsIcon icon={ComputerTerminal01Icon} strokeWidth={1.75} />
      Rex enabled
    </Badge>
  );
}
