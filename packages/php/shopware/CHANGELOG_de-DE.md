# 0.6.11

- Das Plugin kann eine Wallet verbinden, die die Form der Anfrage prüft, etwa Rizful. Seit 0.6.8 schlug das Speichern des Codes einer solchen Wallet mit einer Relay-Zeitüberschreitung fehl, und ein Shop, der bereits einen solchen Code hatte, erstellte keine Checkouts mehr.
- Lehnt eine Wallet eine Anfrage ab, werden ihre eigene Meldung und ihr Code sofort gemeldet, nicht eine Relay-Zeitüberschreitung.

# 0.6.10

- Eine Zahlung, die mehr als eine Minute nach dem Erstellen der Rechnung eingeht, wird jetzt auch gefunden, wenn die Wallet Alby Hub ist. Bisher blieb die Bestellung unbezahlt, und der bezahlte Versuch wurde als nicht gefunden geschlossen, obwohl das Geld in der Wallet war.
- So geschlossene Versuche der letzten 90 Tage werden beim ersten Abgleich nach dem Update einmalig erneut gegen die Wallet geprüft. Ein bezahlter Versuch markiert seine Bestellung als bezahlt.

# 0.6.9

- Keine Änderungen am Plugin selbst. Veröffentlicht mit der vollständigen Paketfamilie 0.6.9.

# 0.6.8

- Sicherheit: Wallet-Ereignisse vom Relay werden vor dem Lesen gegen die Signatur der Wallet geprüft, und eine Rechnung über einen anderen Betrag als den der Bestellung wird abgelehnt.
- Eine unlesbare Wallet-Zeile lässt eine bezahlte Bestellung nicht mehr verfallen, und eine Zahlung, deren Zustellung fehlschlug, wird beim nächsten Abgleich erneut gelesen.
- Abrufe bei Kursquellen und beim Swap-Anbieter haben ein Zeitlimit, ein Fehler des Swap-Anbieters beim Angebot ist ein wiederholbarer 503, und fehlerhafte Anfragen werden abgelehnt, bevor die Datenbank gelesen wird.
- Fehlt eine OpenReceive-Tabelle, erscheint „the OpenReceive tables have not been migrated“. Neue MySQL-Installationen speichern Checkpoints und Swap-Daten als MEDIUMTEXT.

# 0.6.7

- OpenReceive wird im Checkout nicht angeboten, wenn die Bestellung in einer Währung ist, für die die Kursquellen keinen Kurs liefern; der Doctor nennt solche Shop-Währungen, statt an ihnen zu scheitern.

# 0.6.6

- Keine Änderungen am Plugin selbst. Veröffentlicht mit der vollständigen Paketfamilie 0.6.6.

# 0.6.5

- Erfüllt die Code-Prüfungen des Shopware Stores: keine Repository-Aufrufe in Schleifen, und die Abgleichsaufgabe läuft alle fünf Minuten.

# 0.6.4

- Erste Version: Bitcoin-Lightning-Zahlungen direkt in die eigene Wallet, mit einem NWC-Code, der nur empfangen kann, für Shopware 6.6.5 und neuer sowie 6.7. Der Kunde bezahlt auf der Zahlungsseite der Bestellung; die abgeschlossene Zahlung markiert die Transaktion der Bestellung als bezahlt. Eine geplante Aufgabe schließt Zahlungen ab, bei denen der Kunde die Seite vor dem Zahlungseingang verlassen hat.
- Optional USDT, USDC, SOL und ETH über einen eingerichteten Swap-Anbieter, der als Bitcoin über Lightning an die eigene Wallet auszahlt.
