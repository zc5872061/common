from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer


class StaticHandler(SimpleHTTPRequestHandler):
    extensions_map = SimpleHTTPRequestHandler.extensions_map.copy()
    extensions_map.update({
        ".js": "text/javascript",
        ".mjs": "text/javascript",
        ".css": "text/css",
    })


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", 4173), StaticHandler)
    print("Local preview: http://localhost:4173/")
    server.serve_forever()
