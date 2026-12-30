# frozen_string_literal: true

require "rails/generators/base"
require "rails/generators/active_record"
require "rails/generators/active_record/migration"
require "openreceive/fulfillment_note"

module OpenReceive
  module Generators
    class InstallGenerator < ::Rails::Generators::Base
      include ::ActiveRecord::Generators::Migration

      namespace "openreceive:install"
      source_root File.expand_path("templates", __dir__)
      desc "Installs the OpenReceive routes, initializer, and one migration creating both " \
           "engine tables (openreceive_payments and the openreceive_meta reconcile gate). " \
           "The OpenReceivePayment model is engine-owned; only the tables live in the host database."

      class_option :skip_initializer, type: :boolean, default: false
      class_option :skip_route, type: :boolean, default: false
      class_option :skip_migration, type: :boolean, default: false

      def create_openreceive_migration
        return if options[:skip_migration]

        migration_template "migration.rb", "db/migrate/create_openreceive_tables.rb"
      end

      def create_initializer
        template "initializer.rb", "config/initializers/openreceive.rb" unless options[:skip_initializer]
      end

      def mount_engine
        route %(mount OpenReceive::Engine => "/openreceive") unless options[:skip_route]
      end

      private

      # The exactly-once fulfillment note, shared verbatim with the JS scaffold.
      #
      # Rails and Thor binread their templates, so ERB builds the output in
      # ASCII-8BIT. The note is UTF-8 prose, and concatenating the two raises
      # Encoding::CompatibilityError — so hand ERB the same bytes tagged the
      # way it expects. Thor writes the result in binary mode, so the file on
      # disk is still correct UTF-8.
      def fulfillment_note(prefix)
        OpenReceive::FulfillmentNote.render(prefix: prefix).dup.force_encoding(Encoding::BINARY)
      end

      def migration_version
        "#{::ActiveRecord::VERSION::MAJOR}.#{::ActiveRecord::VERSION::MINOR}"
      end

      # Mirrors the JS OPENRECEIVE_PAYMENTS_SCHEMA_VERSION.
      def schema_version
        OpenReceive::Server::PAYMENTS_SCHEMA_VERSION
      end

      # Postgres has regex matching; sqlite needs GLOB. Emitted as a Ruby
      # string literal so the migration carries the right one for the adapter
      # the app actually runs.
      #
      # Rendered as the right-hand side of `hash_check =` at method-body
      # indentation, so the branch reads as ordinary Ruby in the file the
      # developer opens right after running the generator.
      def payment_hash_check_sql
        <<~RUBY.chomp.gsub(/^/, "      ")
          if connection.adapter_name.downcase.include?("postgres")
            "payment_hash ~ '^[0-9a-f]{64}$'"
          else
            "length(payment_hash) = 64 AND payment_hash NOT GLOB '*[^0-9a-f]*'"
          end
        RUBY
      end

      # MySQL and MariaDB get their own rendering, chosen at generate time:
      # they have no ON CONFLICT, treat `key` as a reserved word, compare text
      # without regard to case unless the table says otherwise, and do not roll
      # a failed migration back. That rendering puts the indexes and the checks
      # inside CREATE TABLE and writes the payment-hash check as
      # `REGEXP '(?-i)...'`, the form the JS and Go engines write, which both
      # servers read (MariaDB has no REGEXP_LIKE). The postgres/sqlite rendering
      # keeps branching at migration runtime and stays unchanged.
      def mysql_adapter?
        %w[mysql2 trilogy].include?(database_adapter)
      end

      def database_adapter
        ActiveRecord::Base.connection_db_config.adapter.to_s
      rescue StandardError
        ""
      end
    end
  end
end
