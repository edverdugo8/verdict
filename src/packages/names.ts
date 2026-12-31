import { builtinModules } from "node:module";

export type Ecosystem = "npm" | "pypi";

const NPM_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;
const NODE_BUILTINS = new Set(builtinModules);

/** The npm package an import specifier refers to, or null when it is not a registry package. */
export function npmPackageOf(specifier: string): string | null {
  if (/^[./#~$]/.test(specifier) || specifier.startsWith("@/") || /[:\\\s?!]/.test(specifier)) return null;
  const parts = specifier.split("/");
  const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? "");
  if (NODE_BUILTINS.has(name) || !NPM_NAME.test(name)) return null;
  if (name.startsWith("@") && parts.length < 2) return null;
  return name;
}

export function isNpmName(name: string): boolean {
  return NPM_NAME.test(name) && name.length <= 214;
}

/** PEP 503 normalisation: PyPI treats `Foo_Bar`, `foo.bar` and `foo-bar` as one name. */
export function normalizePy(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, "-");
}

export const PY_STDLIB = new Set(
  `__future__ __main__ _thread abc aifc antigravity argparse array ast asynchat asyncio asyncore atexit audioop base64
  bdb binascii binhex bisect builtins bz2 cProfile calendar cgi cgitb chunk cmath cmd code codecs codeop collections
  colorsys compileall compression concurrent configparser contextvars contextlib copy copyreg crypt csv ctypes curses
  dataclasses datetime dbm decimal difflib dis distutils doctest email encodings ensurepip enum errno faulthandler fcntl
  filecmp fileinput fnmatch formatter fractions ftplib functools gc genericpath getopt getpass gettext glob graphlib grp
  gzip hashlib heapq hmac html http idlelib imaplib imghdr imp importlib inspect io ipaddress itertools json keyword
  lib2to3 linecache locale logging lzma mailbox mailcap marshal math mimetypes mmap modulefinder msilib msvcrt
  multiprocessing netrc nis nntplib nt ntpath nturl2path numbers opcode operator optparse os ossaudiodev parser pathlib
  pdb pickle pickletools pipes pkgutil platform plistlib poplib posix posixpath pprint profile pstats pty pwd py_compile
  pyclbr pydoc pydoc_data pyexpat queue quopri random re readline reprlib resource rlcompleter runpy sched secrets
  select selectors shelve shlex shutil signal site smtpd smtplib sndhdr socket socketserver spwd sqlite3 sre_compile
  sre_constants sre_parse ssl stat statistics string stringprep struct subprocess sunau symbol symtable sys sysconfig
  syslog tabnanny tarfile telnetlib tempfile termios test textwrap this threading time timeit tkinter token tokenize
  tomllib trace traceback tracemalloc tty turtle turtledemo types typing unicodedata unittest urllib uu uuid venv
  warnings wave weakref webbrowser winreg winsound wsgiref xdrlib xml xmlrpc zipapp zipfile zipimport zlib zoneinfo
  _typeshed`.split(/\s+/),
);

/** Import names whose PyPI package is called something else. */
export const PY_ALIASES: Record<string, string> = {
  attr: "attrs", bs4: "beautifulsoup4", bson: "pymongo", cairo: "pycairo", cv2: "opencv-python",
  Crypto: "pycryptodome", Cryptodome: "pycryptodomex", dateutil: "python-dateutil", decouple: "python-decouple",
  discord: "discord.py", django_filters: "django-filter", docx: "python-docx", dotenv: "python-dotenv",
  engineio: "python-engineio", faiss: "faiss-cpu", fitz: "pymupdf", flask_cors: "flask-cors", gi: "pygobject",
  git: "gitpython", github: "pygithub", gitlab: "python-gitlab", grpc: "grpcio", igraph: "igraph", jose: "python-jose",
  jwt: "pyjwt", kafka: "kafka-python", ldap: "python-ldap", Levenshtein: "levenshtein", lxml: "lxml", magic: "python-magic",
  markdown_it: "markdown-it-py", mpl_toolkits: "matplotlib", multipart: "python-multipart", MySQLdb: "mysqlclient",
  nacl: "pynacl", OpenSSL: "pyopenssl", PIL: "pillow", pkg_resources: "setuptools", pptx: "python-pptx",
  psycopg2: "psycopg2-binary", pylab: "matplotlib", pythoncom: "pywin32", pywintypes: "pywin32", rest_framework: "djangorestframework",
  ruamel: "ruamel.yaml", serial: "pyserial", skimage: "scikit-image", sklearn: "scikit-learn", slugify: "python-slugify",
  socketio: "python-socketio", socks: "pysocks", telegram: "python-telegram-bot", usb: "pyusb", websocket: "websocket-client",
  win32api: "pywin32", win32con: "pywin32", win32gui: "pywin32", xdist: "pytest-xdist", yaml: "pyyaml", zmq: "pyzmq",
};

/** Shared top-level namespaces: the import alone does not say which package it needs. */
export const PY_NAMESPACES = new Set(["google", "azure", "zope", "backports", "sphinxcontrib", "jaraco", "opentelemetry"]);
