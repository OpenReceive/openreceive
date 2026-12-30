# 0.6.21

- Die Zahlungsseite öffnet die Zahlung wieder, die ein Kunde begonnen hatte: dieselbe Rechnung oder denselben Tausch mit seiner Einzahlungsadresse.
- Ein Kunde, der mit einer anderen Währung bezahlt hat und eine Rückerstattung erhält, findet den Rückerstattungsschritt wieder auf der Zahlungsseite der Bestellung, auch nachdem die Bestellung anders bezahlt oder storniert wurde.
- Eine fehlgeschlagene oder abgelaufene Rechnung wird als solche angezeigt, und eine neue kann erstellt werden.

# 0.6.20

- Eine Zahlung für einen älteren Gesamtbetrag markiert die Bestellung nicht mehr als vollständig bezahlt. Eine Rechnung bleibt zahlbar, auch wenn sich die Bestellung danach geändert hat; das Plugin vergleicht jetzt Betrag und Währung der Rechnung mit der Bestellung zum Zeitpunkt des Zahlungseingangs. Weichen sie ab, wird die Transaktion auf „Teilweise bezahlt“ gesetzt, und die Zahlung wird weiterhin erfasst.
- Ein dauerhaft laufender Message-Worker übernimmt einen geänderten Wallet-Code ohne Neustart.

# 0.6.19

- Keine Änderungen am Plugin selbst. Veröffentlicht zusammen mit allen Paketen der Version 0.6.19.

# 0.6.18

- Keine Änderungen am Plugin selbst. Veröffentlicht zusammen mit allen Paketen der Version 0.6.18.

# 0.6.17

- Keine Änderungen am Plugin selbst. Veröffentlicht zusammen mit allen Paketen der Version 0.6.17.

# 0.6.16

- Keine Änderungen am Plugin selbst. Veröffentlicht zusammen mit allen Paketen der Version 0.6.16.

# 0.6.15

- Keine Änderungen am Plugin selbst. Veröffentlicht zusammen mit allen Paketen der Version 0.6.15.

# 0.6.14

- Das Plugin funktioniert auch auf Hostings, die PHPs `allow_url_fopen` abschalten, wie es viele Shared-Hosting-Anbieter tun. Dort schlug das Speichern eines Wallet-Codes mit „Configured NWC relays are unavailable“ fehl.

# 0.6.13

- Der Betrag unter dem QR-Code bleibt beisammen. Bei einer Bestellung mit Geldpreis, etwa „19,174 sats / $12.00 USD“, stand „USD“ allein in der zweiten Zeile; jetzt bricht die Zeile neben dem Schrägstrich um.

# 0.6.12

- Nach einer Zahlung bleibt „Payment received“ zwei Sekunden stehen, dann gelangt der Kunde auf Shopwares eigene Seite für eine abgeschlossene Bestellung. Bisher wurde die Zahlungsseite neu geladen.
- Swaps funktionieren mit einem FixedFloat-Code von FixedFloats eigenem Host (`ff.io`). Das Plugin sendete seine Anfragen an den Swap-Anbieter ohne `Accept`-Header, und dieser Host antwortete mit einer Fehlerseite, sodass im Checkout keine Coins angeboten wurden.
- `bin/console openreceive:doctor` nennt bei einer neuen Installation, wann die geplante Aufgabe zum ersten Mal läuft. Bisher stand dort „last run never“ neben „OpenReceive is ready.“
- Der Checkout ist in jedem Theme gleich groß. Er richtet sich nicht mehr nach der Schriftgröße, die ein Theme für das Wurzelelement setzt.
- Zwischen dem 17.11.2026 und dem 17.12.2026 wurden sechs Sicherheitshinweise zu Guzzle veröffentlicht. Das Plugin verwendet das Guzzle des Shops: `composer update guzzlehttp/guzzle guzzlehttp/psr7` installiert 7.19.1 oder neuer.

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
