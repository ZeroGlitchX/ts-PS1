export function element<T extends HTMLElement = HTMLElement>(id: string): T {
    return document.getElementById(id) as T;
}

export function load(key: string): string {
    try { return localStorage.getItem("ts-ps1:" + key) ?? ""; }
    catch { return ""; }
}

export function save(key: string, value: string) {
    try { localStorage.setItem("ts-ps1:" + key, value); }
    catch { element("storage-warning").hidden = false; }
}
