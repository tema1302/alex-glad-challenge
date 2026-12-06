// Route-level skeleton: список задач отвечает скелетоном строк.
import { Skeleton } from '../../components/ui/Skeleton';

export default function Loading() {
  return (
    <div className="space-y-4" aria-busy="true" aria-label="Загрузка задач">
      <Skeleton variant="line" className="h-6 w-40" />
      <Skeleton className="h-12" />
      <Skeleton className="h-12" />
      <Skeleton className="h-12" />
    </div>
  );
}
