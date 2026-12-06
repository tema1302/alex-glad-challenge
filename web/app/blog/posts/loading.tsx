// Route-level skeleton: список постов отвечает скелетоном, а не пустотой.
import { Skeleton } from '../../components/ui/Skeleton';

export default function Loading() {
  return (
    <div className="space-y-4" aria-busy="true" aria-label="Загрузка постов">
      <Skeleton variant="line" className="h-6 w-44" />
      <Skeleton className="h-16" />
      <Skeleton className="h-16" />
      <Skeleton className="h-16" />
      <Skeleton className="h-16" />
    </div>
  );
}
