import { lazy, Suspense } from "react";

export default function dynamic(load) {
  const Component = lazy(load);
  return props => <Suspense><Component {...props} /></Suspense>;
}
