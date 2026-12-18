const router = { replace(url) { history.replaceState(null, "", url); } };
const params = new URLSearchParams(location.search);
export const useRouter = () => router;
export const useSearchParams = () => params;
