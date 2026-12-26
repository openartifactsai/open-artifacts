import { useState } from 'react';
export function Probe() { const [count, setCount] = useState(0); return <button id="hot-probe" onClick={() => setCount(count + 1)}>Before: {count}</button>; }